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
  if (m_worker) {
    m_worker->requestShutdown();
    QMetaObject::invokeMethod(m_worker, "shutdown", Qt::BlockingQueuedConnection);
  }

  if (m_thread) {
    m_thread->quit();
    m_thread->wait();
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
  connect(m_worker, &PreviewReelWorker::ready, this, &PreviewReelComponent::onReady);
  connect(m_worker, &PreviewReelWorker::failed, this, &PreviewReelComponent::onFailed);

  m_thread->start();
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
void PreviewReelComponent::cancel()
{
  if (!m_worker)
    return;

  m_latestRequestId = 0;
  m_worker->setLatestRequest(0);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::onReady(quint64 id, const QString& cacheKey, const QString& data,
                                   int clipCount)
{
  if (id != m_latestRequestId)
    return;

  emit reelReady(cacheKey, data, clipCount);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void PreviewReelComponent::onFailed(quint64 id, const QString& cacheKey, const QString& error)
{
  if (id != m_latestRequestId)
    return;

  emit reelFailed(cacheKey, error);
}
