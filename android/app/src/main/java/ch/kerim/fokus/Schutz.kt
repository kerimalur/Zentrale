package ch.kerim.fokus

import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Fokus-Schutz: 18+-Sperre und SafeSearch, auch ohne Tailscale.
 *  - Jede Adresse im Browser wird gegen die 18+-Liste der Zentrale geprüft (inkl. Suchmaschinen ohne SafeSearch).
 *  - Nur freigegebene Browser (Standard: Chrome) dürfen laufen; alle anderen Apps, die Webseiten öffnen, sind gesperrt.
 *  - «Privates DNS» muss auf AdGuard Family stehen (erzwingt SafeSearch und sperrt 18+ auf DNS-Ebene).
 *    Fehlt es, sind alle Browser gesperrt, bis es wieder stimmt.
 *  - Einstellungsseiten, mit denen man den Schutz ausschalten könnte, werden sofort wieder verlassen.
 * Die Regeln sind fest eingebaut und funktionieren ohne Verbindung zur Zentrale; die Zentrale liefert nur Updates.
 */
class Schutz(private val ctx: Context, private val speicher: Speicher) {

    // ---------- Einstellungen (Standard eingebaut, Zentrale kann ergänzen) ----------
    private fun konfig(): JSONObject = try { JSONObject(speicher.schutzKonfig) } catch (_: Exception) { JSONObject() }

    val dnsName: String get() = konfig().optString("dns", STANDARD_DNS).ifEmpty { STANDARD_DNS }

    val erlaubteBrowser: Set<String>
        get() {
            val a = konfig().optJSONArray("browserErlaubt") ?: return STANDARD_BROWSER
            val s = (0 until a.length()).map { a.optString(it) }.filter { it.isNotEmpty() }.toSet()
            return s.ifEmpty { STANDARD_BROWSER }
        }

    private val suchmaschinen: Set<String>
        get() {
            val a = konfig().optJSONArray("suchmaschinen") ?: return STANDARD_SUCHMASCHINEN
            return STANDARD_SUCHMASCHINEN + (0 until a.length()).map { a.optString(it).lowercase() }.filter { it.contains('.') }
        }

    // ---------- 18+-Liste ----------
    private val datei = File(ctx.filesDir, "schutz-liste.txt")
    @Volatile private var liste: HashSet<String>? = null

    private fun listeLaden(): HashSet<String> {
        liste?.let { return it }
        val s = HashSet<String>(100_000)
        try { if (datei.exists()) datei.forEachLine { z -> val d = z.trim(); if (d.isNotEmpty()) s.add(d) } } catch (_: Exception) {}
        liste = s
        return s
    }

    val listeAnzahl: Int get() = listeLaden().size

    /** Auf einem Hintergrund-Thread aufrufen: holt die Liste, wenn die Zentrale eine neue meldet. */
    fun listeAktualisieren() {
        val soll = konfig().optJSONObject("liste")?.optString("hash").orEmpty()
        if (soll.isEmpty() || (soll == speicher.schutzListeHash && datei.exists())) return
        val text = Api.schutzListe(speicher) ?: return
        if (text.length < 1000) return
        val tmp = File(ctx.filesDir, "schutz-liste.tmp")
        tmp.writeText(text)
        tmp.renameTo(datei)
        speicher.schutzListeHash = soll
        liste = null
        listeLaden()
    }

    /** Ist diese Adresse (Host) gesperrt? Prüft den Host und alle übergeordneten Domains. */
    fun hostGesperrt(host: String): Boolean {
        val h = host.trim().lowercase().trimEnd('.')
        if (!h.contains('.')) return false
        val l = listeLaden()
        val sm = suchmaschinen
        var rest = h
        while (rest.contains('.')) {
            if (rest in l || rest in sm) return true
            rest = rest.substringAfter('.')
        }
        return false
    }

    // ---------- Browser ----------
    private var browserCache: Set<String> = emptySet()
    private var browserZeit = 0L

    /** Alle Apps, die beliebige Webseiten öffnen können (also Browser), ausser unserer eigenen. */
    fun browserPakete(): Set<String> {
        val nun = System.currentTimeMillis()
        if (nun - browserZeit < 10 * 60_000 && browserCache.isNotEmpty()) return browserCache
        val r = HashSet<String>()
        try {
            val i = Intent(Intent.ACTION_VIEW, Uri.parse("https://fokus-pruefung.example/"))
            ctx.packageManager.queryIntentActivities(i, PackageManager.MATCH_ALL).forEach { r.add(it.activityInfo.packageName) }
        } catch (_: Exception) {}
        r.remove(ctx.packageName)
        r.removeAll(KEINE_BROWSER)
        browserCache = r
        browserZeit = nun
        return r
    }

    fun istFremderBrowser(pkg: String): Boolean = pkg in browserPakete() && pkg !in erlaubteBrowser

    // ---------- DNS-Schutz ----------
    // Zwei gleichwertige Wege (beide erzwingen SafeSearch und sperren 18+ auf DNS-Ebene):
    //  1) Tailscale an, mit Tailscale-DNS → Pi-hole
    //  2) «Privates DNS» auf AdGuard Family (geht ohne Tailscale)
    // Beides zusammen geht auf Android nicht: Privates DNS übersteuert das Tailscale-DNS, dann findet das Handy die Zentrale nicht mehr.
    enum class DnsSchutz { TAILSCALE, ADGUARD, KEINER }

    private var dnsZeit = 0L
    private var dnsWert = DnsSchutz.TAILSCALE

    fun dnsArt(): DnsSchutz {
        val nun = System.currentTimeMillis()
        if (nun - dnsZeit < 3000) return dnsWert
        dnsZeit = nun
        dnsWert = try { dnsPruefen() } catch (_: Exception) { DnsSchutz.TAILSCALE } // im Zweifel nicht aussperren
        return dnsWert
    }

    /** Ist einer der beiden DNS-Schutzwege aktiv? */
    fun dnsOk(): Boolean = dnsArt() != DnsSchutz.KEINER

    private fun privatesDnsOk(): Boolean? {
        val soll = dnsName.lowercase()
        return try {
            val modus = Settings.Global.getString(ctx.contentResolver, "private_dns_mode") ?: return null
            val name = Settings.Global.getString(ctx.contentResolver, "private_dns_specifier")?.trim()?.lowercase()
            modus == "hostname" && name == soll
        } catch (_: Exception) { null }
    }

    /** Tailscale-DNS aktiv? Das VPN-Netz hat dann einen DNS-Server im Tailscale-Bereich (100.64.0.0/10). */
    private fun tailscaleDnsAktiv(): Boolean {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        @Suppress("DEPRECATION")
        for (n in cm.allNetworks) {
            val caps = cm.getNetworkCapabilities(n) ?: continue
            if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
            val lp = cm.getLinkProperties(n) ?: continue
            if (lp.dnsServers.any { a -> val b = a.address; b.size == 4 && (b[0].toInt() and 0xff) == 100 && (b[1].toInt() and 0xff) in 64..127 }) return true
        }
        return false
    }

    private fun keinNetz(): Boolean = try {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        @Suppress("DEPRECATION")
        cm.allNetworks.none { n -> cm.getNetworkCapabilities(n)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true }
    } catch (_: Exception) { false }

    private fun dnsPruefen(): DnsSchutz {
        if (privatesDnsOk() == true) return DnsSchutz.ADGUARD
        if (tailscaleDnsAktiv()) return DnsSchutz.TAILSCALE
        // Ohne Netz gibt es nichts zu schützen (und nichts zu melden)
        if (keinNetz()) return DnsSchutz.TAILSCALE
        // Einstellung nicht lesbar und kein VPN: über die aktiven Netze prüfen
        if (privatesDnsOk() == null) {
            try {
                val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
                @Suppress("DEPRECATION")
                for (n in cm.allNetworks) {
                    val caps = cm.getNetworkCapabilities(n) ?: continue
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
                    if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                    if (cm.getLinkProperties(n)?.privateDnsServerName?.lowercase() == dnsName.lowercase()) return DnsSchutz.ADGUARD
                }
            } catch (_: Exception) { return DnsSchutz.TAILSCALE }
        }
        return DnsSchutz.KEINER
    }

    /**
     * Ohne DNS-Schutz kann SafeSearch nicht erzwungen werden. Dann sind nur diese Suchseiten (genau diese Hosts,
     * nicht ihre Unterseiten wie docs.google.com) im Browser gesperrt – alles andere inkl. Zentrale läuft normal.
     */
    fun suchseiteOhneSchutz(host: String): Boolean = host.lowercase().trimEnd('.') in OHNE_SCHUTZ_GESPERRT

    // ---------- Schutz gegen Deinstallation ----------
    fun adminKomponente() = ComponentName(ctx, AdminEmpfaenger::class.java)

    fun adminAktiv(): Boolean = try {
        (ctx.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager).isAdminActive(adminKomponente())
    } catch (_: Exception) { false }

    // ---------- Zustand für die Zentrale ----------
    fun bericht(): JSONObject {
        val gruende = JSONArray()
        val art = dnsArt()
        val dns = art != DnsSchutz.KEINER
        val admin = adminAktiv()
        if (!dns) gruende.put("Kein DNS-Schutz (weder Tailscale mit Pi-hole noch Privates DNS $dnsName)")
        if (!admin) gruende.put("Schutz vor Deinstallation (Geräteadministrator) ist aus")
        if (listeAnzahl == 0) gruende.put("18+-Liste noch nicht geladen")
        return JSONObject()
            .put("ok", gruende.length() == 0)
            .put("gruende", gruende)
            .put("dns", dns)
            .put("admin", admin)
            .put("liste", listeAnzahl)
    }

    companion object {
        const val STANDARD_DNS = "family.adguard-dns.com"
        val OHNE_SCHUTZ_GESPERRT = setOf(
            "google.com", "www.google.com", "google.ch", "www.google.ch", "google.de", "www.google.de",
            "bing.com", "www.bing.com", "duckduckgo.com", "www.duckduckgo.com", "html.duckduckgo.com",
            "youtube.com", "www.youtube.com", "m.youtube.com",
        )
        val STANDARD_BROWSER = setOf("com.android.chrome")
        /** Apps, die Links öffnen können, aber keine Browser sind (bleiben erlaubt; Schutz dort über Privates DNS). */
        val KEINE_BROWSER = setOf("com.google.android.googlequicksearchbox")
        val STANDARD_SUCHMASCHINEN = setOf(
            "search.brave.com", "startpage.com", "yandex.com", "yandex.ru", "yandex.ch", "ya.ru", "ecosia.org", "qwant.com",
            "mojeek.com", "presearch.com", "search.yahoo.com", "you.com", "kagi.com", "metager.org", "metager.de", "searx.be",
            "search.aol.com", "baidu.com", "yep.com", "gibiru.com",
        )
    }
}
