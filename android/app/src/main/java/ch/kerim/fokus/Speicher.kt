package ch.kerim.fokus

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

// Einstellungen und Zwischenspeicher der App (SharedPreferences).
class Speicher(ctx: Context) {
    private val p = ctx.applicationContext.getSharedPreferences("fokus", Context.MODE_PRIVATE)

    var adresse: String
        get() = p.getString("adresse", "https://homelabkerim.taila4b96b.ts.net:8443")!!
        set(v) = p.edit().putString("adresse", v.trim().trimEnd('/')).apply()
    var token: String?
        get() = p.getString("token", null)
        set(v) = p.edit().putString("token", v).apply()
    var geraetName: String
        get() = p.getString("name", "Pixel")!!
        set(v) = p.edit().putString("name", v).apply()
    var letzterStatus: String
        get() = p.getString("status", "noch nichts gesendet")!!
        set(v) = p.edit().putString("status", v).apply()
    var letzteSperren: String
        get() = p.getString("sperren", "[]")!!
        set(v) = p.edit().putString("sperren", v).apply()
    var bereichRegeln: String
        get() = p.getString("regeln", "{}")!!
        set(v) = p.edit().putString("regeln", v).apply()
    var puffer: String
        get() = p.getString("puffer", "{}")!!
        set(v) = p.edit().putString("puffer", v).apply()

    // ---------- Fokus-Schutz ----------
    /** Schutz-Einstellungen aus der Zentrale (DNS, erlaubte Browser, Suchmaschinen, Hash der 18+-Liste). */
    var schutzKonfig: String
        get() = p.getString("schutzKonfig", "{}")!!
        set(v) = p.edit().putString("schutzKonfig", v).apply()
    /** Hash der gespeicherten 18+-Liste. */
    var schutzListeHash: String
        get() = p.getString("schutzListeHash", "")!!
        set(v) = p.edit().putString("schutzListeHash", v).apply()

    /** Die letzte Sperre mit App und Grund (zur Fehlersuche, wird in der App angezeigt). */
    var sperrGrund: String
        get() = p.getString("sperrGrund", "")!!
        set(v) = p.edit().putString("sperrGrund", v).apply()

    // ---------- Handy-Parkplatz ----------
    /** Beginn der laufenden Parkzeit (ms), 0 = nicht geparkt. */
    var parkSeit: Long
        get() = p.getLong("parkSeit", 0L)
        set(v) = p.edit().putLong("parkSeit", v).apply()
    /** Letzter Zeitpunkt, an dem das Handy sicher geparkt war (für den Fall, dass die App neu startet). */
    var parkZuletzt: Long
        get() = p.getLong("parkZuletzt", 0L)
        set(v) = p.edit().putLong("parkZuletzt", v).apply()
    /** Abgeschlossene Parkzeiten, die die Zentrale noch nicht bestätigt hat: [{von, bis}]. */
    var parkFertig: String
        get() = p.getString("parkFertig", "[]")!!
        set(v) = p.edit().putString("parkFertig", v).apply()
    /** Hat diese App Nicht stören eingeschaltet (dann schaltet sie es beim Abholen wieder aus)? */
    var dndGesetzt: Boolean
        get() = p.getBoolean("dndGesetzt", false)
        set(v) = p.edit().putBoolean("dndGesetzt", v).apply()
    /** Einstellungen aus der Zentrale: {dnd, spiele, apps[]}. Vorgabe gilt, bis die Zentrale etwas liefert. */
    var parkKonfig: String
        get() = p.getString("parkKonfig", "{\"dnd\":true,\"spiele\":true,\"apps\":[\"Snapchat\",\"YouTube\"]}")!!
        set(v) = p.edit().putString("parkKonfig", v).apply()

    fun parkKonfigJson(): JSONObject = try { JSONObject(parkKonfig) } catch (e: Exception) { JSONObject() }

    val gekoppelt: Boolean get() = !token.isNullOrEmpty()

    fun entkoppeln() {
        // Sperren bleiben bestehen (feste Sperren sollen nicht durch Entkoppeln verschwinden)
        p.edit().remove("token").remove("puffer").apply()
    }

    fun sperren(): JSONArray = try { JSONArray(letzteSperren) } catch (e: Exception) { JSONArray() }
    fun regeln(): JSONObject = try { JSONObject(bereichRegeln) } catch (e: Exception) { JSONObject() }
}
