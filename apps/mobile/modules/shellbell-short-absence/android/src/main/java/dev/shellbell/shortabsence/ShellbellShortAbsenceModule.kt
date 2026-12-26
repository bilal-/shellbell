package dev.shellbell.shortabsence

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Keeps the network for a short while after the app leaves the screen. Android otherwise cuts it
 * after a few seconds, and a look at another app costs a whole new connection.
 */
class ShellbellShortAbsenceModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ShellbellShortAbsence")

    Function("begin") { ms: Double ->
      appContext.reactContext?.let { ShortAbsence.begin(it.applicationContext, ms.toLong()) }
    }
    Function("end") { ShortAbsence.end() }
    OnDestroy { ShortAbsence.end() }
  }
}

/** One absence at a time. All of it runs on the main thread, as the job's own callbacks do. */
internal object ShortAbsence {
  private const val JOB = 0x5b0a
  private val main = Handler(Looper.getMainLooper())
  /** JavaScript's timers stop with the app off the screen, so the end is kept here. */
  private val expire = Runnable { finish() }
  /** Real time, which the handler's own clock isn't while the device sleeps. 0 when not away. */
  private var until = 0L
  private var scheduler: JobScheduler? = null
  private var finishJob: (() -> Unit)? = null

  fun begin(context: Context, ms: Long) {
    // Expedited jobs, which start at once and need no notification, came with Android 12.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
    main.post {
      finish()
      until = SystemClock.elapsedRealtime() + ms
      main.postDelayed(expire, ms)
      val job = JobInfo.Builder(JOB, ComponentName(context, ShortAbsenceJob::class.java))
        .setExpedited(true)
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .build()
      // Refused or put off, as after many long absences: the app then reconnects on return.
      scheduler = context.getSystemService(JobScheduler::class.java)
      runCatching { scheduler?.schedule(job) }
    }
  }

  fun end() {
    main.post { finish() }
  }

  /** False when there is nothing to wait for: the owner is back, or this is a new process. */
  fun started(finished: () -> Unit): Boolean {
    val away = SystemClock.elapsedRealtime() < until
    if (away) finishJob = finished
    return away
  }

  /** Android took the time back, as on a change of network, which ends the route anyway. */
  fun stopped() {
    finishJob = null
  }

  private fun finish() {
    until = 0
    main.removeCallbacks(expire)
    finishJob?.invoke()
    finishJob = null
    // One Android put off must not start the app later for nothing.
    runCatching { scheduler?.cancel(JOB) }
    scheduler = null
  }
}

/** Does nothing itself: while it runs, Android leaves the app its network. */
class ShortAbsenceJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean =
    ShortAbsence.started { jobFinished(params, false) }

  override fun onStopJob(params: JobParameters): Boolean {
    ShortAbsence.stopped()
    return false
  }
}
