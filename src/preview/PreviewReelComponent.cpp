#include "PreviewReelComponent.h"

#include <QDebug>
#include <QMetaObject>
#include <QThread>

#include "PreviewReelWorker.h"
#include "settings/SettingsComponent.h"
#include "settings/SettingsSection.h"
#include "system/SystemComponent.h"

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelComponent::PreviewReelComponent(QObject* parent)
  : ComponentBase(parent)
{
}

///////////////////////////////////////////////////////////////////////////////////////////////////
PreviewReelComponent::~PreviewReelComponent()
{
  for (PreviewReelWorker* worker : { m_worker, m_posterWorker }) {
    if (!worker)
      continue;

    worker->requestShutdown();
    QMetaObject::invokeMethod(worker, "shutdown", Qt::BlockingQueuedConnection);
  }

  for (QThread* thread : { m_thread, m_posterThread }) {
    if (!thread)
      continue;

    thread->quit();
    thread->wait();
  }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool PreviewReelComponent::componentInitialize()
{
  return true;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::ensureWorker()
{
  if (m_worker)
    return;

  m_thread = new QThread(this);
  m_thread->setObjectName(QStringLiteral("PreviewReelWorker"));

  bool ignoreSslErrors = false;
  bool logTimings = false;
  QString caFile;

  // Settings are not available in every context (for example unit tests).
  if (SettingsComponent::Get().getSection(SETTINGS_SECTION_MAIN)) {
    ignoreSslErrors = SettingsComponent::Get().ignoreSSLErrors();
    logTimings = SettingsComponent::Get().value(SETTINGS_SECTION_VIDEO, "debug.hover_preview").toBool();

#if !defined(Q_OS_WIN) && !defined(Q_OS_MAC)
    if (!ignoreSslErrors && SettingsComponent::Get().autodetectCertBundle())
      caFile = SettingsComponent::Get().detectCertBundlePath();
#endif
  }

  m_worker = new PreviewReelWorker(ignoreSslErrors, caFile, SystemComponent::Get().getUserAgent(),
                                   logTimings);
  m_worker->moveToThread(m_thread);

  connect(m_thread, &QThread::finished, m_worker, &QObject::deleteLater);
  connect(m_worker, &PreviewReelWorker::chunk, this, &PreviewReelComponent::onChunk);
  connect(m_worker, &PreviewReelWorker::failed, this, &PreviewReelComponent::onFailed);

  m_thread->start();
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::ensurePosterWorker()
{
  if (m_posterWorker)
    return;

  ensureWorker();

  m_posterThread = new QThread(this);
  m_posterThread->setObjectName(QStringLiteral("PreviewPosterWorker"));

  // The same configuration as the reel worker: same SSL and certificate
  // handling, same requests on the same streams.
  bool ignoreSslErrors = false;
  bool logTimings = false;
  QString caFile;

  if (SettingsComponent::Get().getSection(SETTINGS_SECTION_MAIN)) {
    ignoreSslErrors = SettingsComponent::Get().ignoreSSLErrors();
    logTimings = SettingsComponent::Get().value(SETTINGS_SECTION_VIDEO, "debug.hover_preview").toBool();

#if !defined(Q_OS_WIN) && !defined(Q_OS_MAC)
    if (!ignoreSslErrors && SettingsComponent::Get().autodetectCertBundle())
      caFile = SettingsComponent::Get().detectCertBundlePath();
#endif
  }

  m_posterWorker = new PreviewReelWorker(ignoreSslErrors, caFile, SystemComponent::Get().getUserAgent(),
                                         logTimings);
  m_posterWorker->moveToThread(m_posterThread);

  connect(m_posterThread, &QThread::finished, m_posterWorker, &QObject::deleteLater);
  connect(m_posterWorker, &PreviewReelWorker::posterReady, this, &PreviewReelComponent::onPoster);

  m_posterThread->start();
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::requestReel(const QString& cacheKey, const QString& url,
                                       qint64 durationMs, const QVariantList& chapterStartsMs,
                                       int maxClips, qint64 height, qint64 bitrate)
{
  if (cacheKey.isEmpty() || url.isEmpty())
    return;

  ensureWorker();

  const quint64 id = ++m_nextRequestId;
  m_latestRequestId = id;

  // A plain atomic store: it makes the worker drop the reel it is building and
  // pick this one up as soon as it gets to it.
  m_worker->setLatestRequest(id);

  QMetaObject::invokeMethod(m_worker, "generate", Qt::QueuedConnection,
                            Q_ARG(quint64, id),
                            Q_ARG(QString, cacheKey),
                            Q_ARG(QString, url),
                            Q_ARG(qint64, durationMs),
                            Q_ARG(QVariantList, chapterStartsMs),
                            Q_ARG(int, maxClips),
                            Q_ARG(qint64, height),
                            Q_ARG(qint64, bitrate));
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::requestPoster(const QString& cacheKey, const QString& url,
                                         qint64 durationMs, const QVariantList& chapterStartsMs,
                                         qint64 height, qint64 bitrate)
{
  // Without a duration the worker cannot tell where the reel will start, and a
  // picture of the wrong moment would only flicker before the reel.
  if (cacheKey.isEmpty() || url.isEmpty() || durationMs <= 0)
    return;

  ensurePosterWorker();

  const quint64 id = ++m_nextPosterId;
  m_latestPosterId = id;
  m_posterWorker->setLatestRequest(id);

  // The first clip of the reel is where the picture has to come from.
  const PreviewReelWorker::Shape shape = PreviewReelWorker::shapeFor(height, bitrate);
  QVector<qint64> chapters;
  for (const QVariant& value : chapterStartsMs) {
    bool ok = false;
    const qint64 start = value.toLongLong(&ok);
    if (ok)
      chapters.append(start);
  }

  const QVector<PreviewReelWorker::Clip> clips =
    PreviewReelWorker::pickClips(durationMs, chapters, shape);
  if (clips.isEmpty())
    return;

  QMetaObject::invokeMethod(m_posterWorker, "poster", Qt::QueuedConnection,
                            Q_ARG(quint64, id),
                            Q_ARG(QString, cacheKey),
                            Q_ARG(QString, url),
                            Q_ARG(qint64, clips.first().startMs));
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::cancel()
{
  if (m_worker) {
    m_latestRequestId = 0;
    m_worker->setLatestRequest(0);
  }

  if (m_posterWorker) {
    m_latestPosterId = 0;
    m_posterWorker->setLatestRequest(0);
  }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::onPoster(quint64 id, const QString& cacheKey, const QString& data)
{
  if (id != m_latestPosterId)
    return;

  emit reelPoster(cacheKey, data);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::onChunk(quint64 id, const QString& cacheKey, const QString& data,
                                   bool last)
{
  if (id != m_latestRequestId)
    return;

  emit reelChunk(cacheKey, data, last);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::onFailed(quint64 id, const QString& cacheKey, const QString& error)
{
  if (id != m_latestRequestId)
    return;

  emit reelFailed(cacheKey, error);
}
