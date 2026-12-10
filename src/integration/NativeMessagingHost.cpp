#include "app/Logger.h"
#include "app/Paths.h"
#include "integration/SwStreamSessionManager.h"

#include <QCoreApplication>
#include <QDBusConnection>
#include <QDBusInterface>
#include <QDBusMessage>
#include <QDateTime>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QProcess>
#include <QSaveFile>
#include <QStandardPaths>
#include <QThread>
#include <QUrl>
#include <QVariantMap>
#include <iostream>

namespace {
// Version of the extension-to-host message contract. The browser extension
// sends the same number; a mismatch is reported instead of being guessed at.
constexpr int kProtocolVersion = 2;

QByteArray readNativeMessage()
{
    quint32 size = 0;
    std::cin.read(reinterpret_cast<char*>(&size), sizeof(size));
    // POST bodies are encoded as base64, so allow a bounded 4 MiB binary body
    // plus protocol metadata instead of the former 1 MiB request envelope.
    if (!std::cin || size == 0 || size > 8 * 1024 * 1024) return {};
    QByteArray payload(static_cast<qsizetype>(size), Qt::Uninitialized);
    std::cin.read(payload.data(), size);
    return std::cin ? payload : QByteArray {};
}

void writeNativeMessage(const QJsonObject& object)
{
    const auto payload = QJsonDocument(object).toJson(QJsonDocument::Compact);
    const auto size = static_cast<quint32>(payload.size());
    std::cout.write(reinterpret_cast<const char*>(&size), sizeof(size));
    std::cout.write(payload.constData(), payload.size());
    std::cout.flush();
}

QJsonObject errorReply(const QString& code, const QString& message)
{
    qtidm::Logger::error(QStringLiteral("NativeMessagingHost"), code + QStringLiteral(": ") + message);
    return { { QStringLiteral("ok"), false }, { QStringLiteral("code"), code }, { QStringLiteral("message"), message } };
}

bool validRequestId(const QString& value)
{
    if (value.isEmpty() || value.size() > 128) return false;
    for (const auto ch : value) {
        if (!(ch.isLetterOrNumber() || ch == QLatin1Char('.') || ch == QLatin1Char(':')
              || ch == QLatin1Char('-') || ch == QLatin1Char('_'))) return false;
    }
    return true;
}

// A bounded record of the download requests this host has already applied.
// A browser can deliver one user download twice, for example when a Manifest V3
// worker stops after sending a request but before the reply arrives. The user
// must not see a second confirmation prompt for the same download, and the host
// process is short-lived, so the record is persisted.
class RequestLedger final {
public:
    explicit RequestLedger(QString path)
        : path_(std::move(path))
    {
        load();
    }

    bool contains(const QString& requestId) const { return entries_.contains(requestId); }

    void record(const QString& requestId)
    {
        const auto now = QDateTime::currentMSecsSinceEpoch();
        prune(now);
        entries_.insert(requestId, now);
        persist(now);
    }

private:
    static constexpr int kMaxEntries = 256;
    static constexpr qint64 kMaxAgeMs = 24LL * 60 * 60 * 1000;

    void load()
    {
        QFile file(path_);
        if (!file.open(QIODevice::ReadOnly)) return;
        const auto document = QJsonDocument::fromJson(file.readAll());
        if (!document.isObject()) return;
        const auto now = QDateTime::currentMSecsSinceEpoch();
        const auto values = document.object();
        for (auto it = values.begin(); it != values.end(); ++it) {
            const auto stamp = static_cast<qint64>(it.value().toDouble());
            if (stamp > 0 && now - stamp < kMaxAgeMs) entries_.insert(it.key(), stamp);
        }
    }

    void prune(qint64 now)
    {
        for (auto it = entries_.begin(); it != entries_.end();) {
            if (now - it.value() >= kMaxAgeMs) it = entries_.erase(it);
            else ++it;
        }
        while (entries_.size() >= kMaxEntries) {
            auto oldest = entries_.begin();
            for (auto it = entries_.begin(); it != entries_.end(); ++it) {
                if (it.value() < oldest.value()) oldest = it;
            }
            entries_.erase(oldest);
        }
    }

    void persist(qint64 now) const
    {
        QJsonObject values;
        for (auto it = entries_.begin(); it != entries_.end(); ++it) {
            if (now - it.value() < kMaxAgeMs) values.insert(it.key(), static_cast<double>(it.value()));
        }
        QSaveFile file(path_);
        if (!file.open(QIODevice::WriteOnly)) return;
        file.write(QJsonDocument(values).toJson(QJsonDocument::Compact));
        file.commit();
    }

    QString path_;
    QHash<QString, qint64> entries_;
};

QString executablePath()
{
    const auto sibling = QCoreApplication::applicationDirPath() + QStringLiteral("/qtIDM");
    return QFileInfo::exists(sibling) ? sibling : QStandardPaths::findExecutable(QStringLiteral("qtIDM"));
}

bool validUrl(const QString& value)
{
    const QUrl url(value);
    return url.isValid() && (url.scheme() == QStringLiteral("http") || url.scheme() == QStringLiteral("https") || url.scheme() == QStringLiteral("ftp"));
}

QJsonObject handle(const QJsonObject& object, qtidm::SwStreamSessionManager& swStreams, RequestLedger& ledger)
{
    const auto protocol = object.value(QStringLiteral("protocol"));
    if (!protocol.isUndefined() && protocol.toInt(kProtocolVersion) != kProtocolVersion) {
        return errorReply(QStringLiteral("unsupported-protocol"),
            QStringLiteral("This browser extension uses native-messaging protocol %1, but the installed qtIDM host uses protocol %2. Reinstall or update the qtIDM browser integration.")
                .arg(protocol.toVariant().toString(), QString::number(kProtocolVersion)));
    }
    const auto requestId = object.value(QStringLiteral("requestId")).toString();
    if (object.contains(QStringLiteral("requestId")) && !validRequestId(requestId))
        return errorReply(QStringLiteral("invalid-request-id"), QStringLiteral("Browser sent an invalid request identifier."));
    const auto msgType = object.value(QStringLiteral("type")).toString();
    if (msgType == QStringLiteral("status"))
        return { { QStringLiteral("ok"), true }, { QStringLiteral("status"), QStringLiteral("ready") }, { QStringLiteral("persistent"), true }, { QStringLiteral("swStreamPuller"), true }, { QStringLiteral("protocol"), kProtocolVersion }, { QStringLiteral("applicationVersion"), QStringLiteral(QTIDM_VERSION) } };
    if (msgType == QStringLiteral("swStreamBegin"))
        return swStreams.handleBegin(object);
    if (msgType == QStringLiteral("swStreamChunk"))
        return swStreams.handleChunk(object);
    if (msgType == QStringLiteral("swStreamFinish"))
        return swStreams.handleFinish(object);
    if (msgType == QStringLiteral("swStreamAbort"))
        return swStreams.handleAbort(object);
    if (msgType == QStringLiteral("extractSocialMedia")) {
        const auto url = object.value(QStringLiteral("url")).toString().trimmed();
        if (!validUrl(url)) return errorReply(QStringLiteral("invalid-url"), QStringLiteral("qtIDM can extract only valid HTTP or HTTPS URLs."));
        QString lastError;
        bool launched = false;
        for (int attempt = 0; attempt < 50; ++attempt) {
            QDBusInterface iface(QStringLiteral("io.qtidm.Qtidm"), QStringLiteral("/io/qtidm/Qtidm/Application"), QStringLiteral("io.qtidm.Qtidm.Application"), QDBusConnection::sessionBus());
            if (iface.isValid()) {
                const auto reply = iface.call(QStringLiteral("ExtractSocialMedia"), url);
                if (reply.type() != QDBusMessage::ErrorMessage) return { { QStringLiteral("ok"), true }, { QStringLiteral("accepted"), reply.arguments().value(0).toBool() } };
                lastError = reply.errorMessage();
            } else lastError = QStringLiteral("qtIDM D-Bus service is not available yet.");
            if (!launched) {
                launched = true;
                const auto executable = executablePath();
                if (executable.isEmpty() || !QProcess::startDetached(executable)) return errorReply(QStringLiteral("launch-failed"), QStringLiteral("Could not start qtIDM. Reinstall the qtIDM package and try again."));
            }
            QThread::msleep(100);
        }
        return errorReply(QStringLiteral("application-unavailable"), QStringLiteral("qtIDM started but did not accept the extraction request: %1").arg(lastError));
    }
    QVariantList downloads;
    QStringList urls;
    QString downloadsJson;
    if (object.value(QStringLiteral("downloads")).isArray()) {
        const auto values = object.value(QStringLiteral("downloads")).toArray();
        if (values.isEmpty() || values.size() > 100) return errorReply(QStringLiteral("invalid-downloads"), QStringLiteral("A browser batch must contain between 1 and 100 downloads."));
        for (const auto& value : values) {
            const auto item = value.toObject();
            const auto url = item.value(QStringLiteral("url")).toString();
            if (!validUrl(url)) return errorReply(QStringLiteral("invalid-url"), QStringLiteral("qtIDM can redirect only valid HTTP, HTTPS, or FTP download URLs."));
            QVariantMap headers;
            const auto headerObject = item.value(QStringLiteral("headers")).toObject();
            for (auto it = headerObject.begin(); it != headerObject.end(); ++it) {
                const auto header = it.value().toString();
                if (it.key().contains(QLatin1Char('\n')) || it.key().contains(QLatin1Char('\r')) || header.contains(QLatin1Char('\n')) || header.contains(QLatin1Char('\r')))
                    return errorReply(QStringLiteral("invalid-headers"), QStringLiteral("Browser sent unsafe request headers."));
                headers.insert(it.key(), header);
            }
            const auto method = item.value(QStringLiteral("method")).toString().trimmed().toUpper();
            const auto body = item.value(QStringLiteral("body")).toString().toLatin1();
            if (!method.isEmpty() && method != QStringLiteral("POST")) return errorReply(QStringLiteral("invalid-method"), QStringLiteral("Browser sent an unsupported HTTP method."));
            const auto decodedBody = QByteArray::fromBase64(body);
            if (body.size() > 6 * 1024 * 1024 || decodedBody.size() > 4 * 1024 * 1024
                || (!body.isEmpty() && decodedBody.isEmpty())) return errorReply(QStringLiteral("invalid-body"), QStringLiteral("Browser sent an invalid or oversized POST body."));
            QVariantList cookies;
            const auto cookieArray = item.value(QStringLiteral("cookies")).toArray();
            for (const auto& cVal : cookieArray) {
                const auto cObj = cVal.toObject();
                const auto cName = cObj.value(QStringLiteral("name")).toString();
                const auto cValStr = cObj.value(QStringLiteral("value")).toString();
                if (cName.contains(QLatin1Char('\n')) || cName.contains(QLatin1Char('\r'))
                    || cValStr.contains(QLatin1Char('\n')) || cValStr.contains(QLatin1Char('\r'))) {
                    return errorReply(QStringLiteral("invalid-cookies"), QStringLiteral("Browser sent unsafe cookie data."));
                }
                QVariantMap cMap;
                cMap.insert(QStringLiteral("name"), cName);
                cMap.insert(QStringLiteral("value"), cValStr);
                cMap.insert(QStringLiteral("domain"), cObj.value(QStringLiteral("domain")).toString());
                cMap.insert(QStringLiteral("hostOnly"), cObj.value(QStringLiteral("hostOnly")).toBool());
                cMap.insert(QStringLiteral("path"), cObj.value(QStringLiteral("path")).toString(QStringLiteral("/")));
                cMap.insert(QStringLiteral("secure"), cObj.value(QStringLiteral("secure")).toBool());
                cMap.insert(QStringLiteral("httpOnly"), cObj.value(QStringLiteral("httpOnly")).toBool());
                cMap.insert(QStringLiteral("session"), cObj.value(QStringLiteral("session")).toBool());
                cMap.insert(QStringLiteral("expirationDate"), static_cast<qint64>(cObj.value(QStringLiteral("expirationDate")).toDouble()));
                cookies.append(cMap);
            }
            downloads.append(QVariantMap { { QStringLiteral("url"), url }, { QStringLiteral("headers"), headers }, { QStringLiteral("cookies"), cookies }, { QStringLiteral("method"), method }, { QStringLiteral("body"), QString::fromLatin1(body) }, { QStringLiteral("suggestedFilename"), item.value(QStringLiteral("suggestedFilename")).toString().trimmed() } });
        }
        // Nested QVariant maps can arrive from D-Bus as opaque QDBusArgument
        // wrappers. JSON uses an unambiguous string signature and preserves
        // the browser payload that was validated above.
        downloadsJson = QString::fromUtf8(QJsonDocument(values).toJson(QJsonDocument::Compact));
    } else if (object.value(QStringLiteral("urls")).isArray()) {
        for (const auto& value : object.value(QStringLiteral("urls")).toArray()) urls.append(value.toString());
    } else if (!object.value(QStringLiteral("prepare")).toBool()) urls.append(object.value(QStringLiteral("url")).toString());
    if (!object.value(QStringLiteral("prepare")).toBool() && urls.isEmpty() && downloads.isEmpty()) return errorReply(QStringLiteral("invalid-url"), QStringLiteral("No download URLs were supplied."));
    for (const auto& url : urls) if (!validUrl(url)) return errorReply(QStringLiteral("invalid-url"), QStringLiteral("qtIDM can redirect only valid HTTP, HTTPS, or FTP download URLs."));

    // Idempotency: the browser can deliver one download more than once. Replay
    // the recorded answer instead of asking qtIDM again, so the user never sees
    // a second confirmation prompt for a request that was already applied.
    if (!requestId.isEmpty() && ledger.contains(requestId))
        return { { QStringLiteral("ok"), true }, { QStringLiteral("accepted"), true }, { QStringLiteral("duplicate"), true } };

    QString lastError;
    bool launched = false;
    for (int attempt = 0; attempt < 50; ++attempt) {
        QDBusInterface iface(QStringLiteral("io.qtidm.Qtidm"), QStringLiteral("/io/qtidm/Qtidm/Application"), QStringLiteral("io.qtidm.Qtidm.Application"), QDBusConnection::sessionBus());
        if (iface.isValid()) {
            if (object.value(QStringLiteral("prepare")).toBool()) return { { QStringLiteral("ok"), true }, { QStringLiteral("prepared"), true }, { QStringLiteral("persistent"), true } };
            const auto reply = !downloads.isEmpty() ? iface.call(QStringLiteral("AddDownloadsJson"), downloadsJson) : (urls.size() == 1 ? iface.call(QStringLiteral("AddUrl"), urls.first(), QVariantMap {}) : iface.call(QStringLiteral("AddUrls"), urls, QVariantMap {}));
            if (reply.type() != QDBusMessage::ErrorMessage) {
                // Record even a refused request: qtIDM already asked the user,
                // so a retry must not prompt again.
                if (!requestId.isEmpty()) ledger.record(requestId);
                return { { QStringLiteral("ok"), true }, { QStringLiteral("accepted"), reply.arguments().value(0).toBool() } };
            }
            lastError = reply.errorMessage();
        } else lastError = QStringLiteral("qtIDM D-Bus service is not available yet.");
        if (!launched) {
            launched = true;
            const auto executable = executablePath();
            if (executable.isEmpty() || !QProcess::startDetached(executable)) return errorReply(QStringLiteral("launch-failed"), QStringLiteral("Could not start qtIDM. Reinstall the qtIDM package and try again."));
        }
        QThread::msleep(100);
    }
    return errorReply(QStringLiteral("application-unavailable"), QStringLiteral("qtIDM started but did not accept the download request: %1").arg(lastError));
}
}

int main(int argc, char** argv)
{
    QCoreApplication app(argc, argv);
    qtidm::Paths::ensureRuntimeDirs();
    qtidm::Logger::install();
    // Native messaging ports are streams, not one-request processes.  Keep the
    // host alive and correlate every response so browsers can safely pipeline.
    qtidm::SwStreamSessionManager swStreams;
    RequestLedger ledger(qtidm::Paths::dataDir() + QStringLiteral("/native-host-requests.json"));
    while (true) {
        const auto payload = readNativeMessage();
        if (payload.isEmpty()) break;
        QJsonParseError parseError;
        const auto doc = QJsonDocument::fromJson(payload, &parseError);
        QJsonObject reply = parseError.error == QJsonParseError::NoError && doc.isObject()
            ? handle(doc.object(), swStreams, ledger) : errorReply(QStringLiteral("invalid-message"), QStringLiteral("Browser sent an invalid native-messaging request."));
        if (doc.isObject()) {
            // Echo the correlation id and the idempotency key so the extension
            // can match the answer to the exact request it sent.
            for (const auto* key : { "id", "requestId" }) {
                const auto name = QString::fromLatin1(key);
                if (doc.object().contains(name)) reply.insert(name, doc.object().value(name));
            }
        }
        writeNativeMessage(reply);
    }
    return 0;
}
