package ch.kerim.fokus

import android.app.admin.DeviceAdminReceiver
import android.content.Context
import android.content.Intent

/**
 * Geräteadministrator: verhindert, dass die Fokus-App einfach deinstalliert wird.
 * Zum Deinstallieren müsste man zuerst den Administrator abschalten – diese Einstellungsseite sperrt die App.
 */
class AdminEmpfaenger : DeviceAdminReceiver() {
    override fun onDisableRequested(context: Context, intent: Intent): CharSequence =
        "Der Fokus-Schutz wird damit ausgeschaltet. Die Zentrale meldet das."
}
