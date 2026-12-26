package ch.kerim.fokus

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Toast
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Bedienungshilfe: misst die Zeit pro App, meldet sie an die Zentrale und setzt Sperren um.
 * Sperren (App/Bereich) kommen aus der Zentrale, die Erkennung der Bereiche (View-IDs) ebenfalls.
 */
class FokusService : AccessibilityService() {
    private val handler = Handler(Looper.getMainLooper())
    private val netz = Executors.newSingleThreadExecutor()
    private lateinit var speicher: Speicher
    lateinit var parken: Parken
    lateinit var schutz: Schutz

    private val puffer = HashMap<String, Int>()
    private var jetzt: String? = null
    private var sekSeitSenden = 0
    private val tick = 5
    private val sendeAlle = 30

    private val labelCache = HashMap<String, String>()
    private var ignorierte: Set<String> = emptySet()
    private var letzteAktion = 0L
    private var letzterHinweis = 0L
    private var letzteAuswertung = 0L

    // ---------- Inspektor: zeichnet auf, welche Elemente (View-IDs) die fremde App zeigt ----------
    private var inspektorBis = 0L
    private var inspektorLetzte = 0L
    private var inspektorHash = 0
    private val inspektorLog = StringBuilder()
    private var inspektorStart = 0L

    fun inspektorStarten(sekunden: Int) {
        inspektorLog.setLength(0)
        inspektorStart = System.currentTimeMillis()
        inspektorBis = inspektorStart + sekunden * 1000L
        inspektorHash = 0
        handler.postDelayed({ inspektorFertig() }, sekunden * 1000L + 500)
    }

    private fun inspektorFertig() {
        if (inspektorBis == 0L) return
        inspektorBis = 0L
        val text = inspektorLog.toString().ifEmpty { "(nichts aufgezeichnet)" }
        netz.execute {
            try {
                val a = Api.diagnose(speicher, text)
                speicher.letzterStatus = if (a.status == 200) "Inspektor gesendet" else "Inspektor-Fehler ${a.status}"
            } catch (e: Exception) { speicher.letzterStatus = "Inspektor: Zentrale nicht erreichbar" }
        }
    }

    private fun inspektorSammeln(pkg: String) {
        val nun = System.currentTimeMillis()
        if (nun - inspektorLetzte < 1200) return
        inspektorLetzte = nun
        val root = rootInActiveWindow ?: return
        val ids = java.util.TreeSet<String>()
        var anzahl = 0
        fun gehen(n: AccessibilityNodeInfo?, tiefe: Int) {
            if (n == null || anzahl > 1500 || tiefe > 40) return
            anzahl++
            val id = n.viewIdResourceName?.substringAfter(":id/")
            val desc = n.contentDescription?.toString()?.take(24)
            if (id != null) {
                val teile = StringBuilder(id)
                if (n.isSelected) teile.append('*')
                if (!desc.isNullOrEmpty() && (n.isSelected || n.isClickable)) teile.append(" [").append(desc).append(']')
                ids.add(teile.toString())
            }
            for (i in 0 until n.childCount) gehen(n.getChild(i), tiefe + 1)
        }
        gehen(root, 0)
        val h = ids.hashCode()
        if (h == inspektorHash) return
        inspektorHash = h
        inspektorLog.append("--- +").append((nun - inspektorStart) / 1000).append("s ").append(pkg).append('\n')
        inspektorLog.append(ids.take(150).joinToString("\n")).append('\n')
    }

    private val ticker = object : Runnable {
        override fun run() {
            try { zaehlen() } catch (_: Exception) {}
            handler.postDelayed(this, tick * 1000L)
        }
    }

    companion object { @Volatile var instanz: FokusService? = null }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instanz = this
        speicher = Speicher(this)
        schutz = Schutz(this, speicher)
        netz.execute { try { schutz.listeAktualisieren() } catch (_: Exception) {} }
        try {
            val alt = speicher.puffer
            val o = JSONObject(alt)
            o.keys().forEach { puffer[it] = o.getInt(it) }
        } catch (_: Exception) {}
        ignorierte = ignorierteSammeln()
        if (::parken.isInitialized) parken.stop()
        parken = Parken(this, speicher, handler) { sekSeitSenden = 0; senden() }
        parken.start()
        handler.removeCallbacks(ticker)
        handler.postDelayed(ticker, tick * 1000L)
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instanz = null
        if (::parken.isInitialized) parken.stop()
        handler.removeCallbacks(ticker)
        handler.removeCallbacks(nachpruefung)
        speichern()
        return super.onUnbind(intent)
    }

    override fun onInterrupt() {}

    // ---------- Zeit zählen ----------
    private fun ignorierteSammeln(): Set<String> {
        val r = HashSet<String>()
        r.add(packageName)
        r.add("com.android.systemui")
        r.add("android")
        try {
            val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
            packageManager.queryIntentActivities(home, PackageManager.MATCH_ALL).forEach { r.add(it.activityInfo.packageName) }
            (getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).enabledInputMethodList.forEach { r.add(it.packageName) }
        } catch (_: Exception) {}
        return r
    }

    private fun aktiv(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val km = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        return pm.isInteractive && !km.isKeyguardLocked
    }

    private fun label(pkg: String): String = labelCache.getOrPut(pkg) {
        try {
            val info = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(info).toString()
        } catch (_: Exception) { pkg }
    }

    private fun vordergrundPaket(): String? = try { rootInActiveWindow?.packageName?.toString() } catch (_: Exception) { null }

    // ---------- Browser: Adresse aus der Adressleiste lesen (Webseiten messen und sperren, unabhängig von DNS) ----------
    private val browser = mapOf(
        "com.android.chrome" to "com.android.chrome:id/url_bar",
        "com.brave.browser" to "com.brave.browser:id/url_bar",
        "com.microsoft.emmx" to "com.microsoft.emmx:id/url_bar",
        "com.opera.browser" to "com.opera.browser:id/url_field",
        "org.mozilla.firefox" to "org.mozilla.firefox:id/mozac_browser_toolbar_url_view",
        "com.sec.android.app.sbrowser" to "com.sec.android.app.sbrowser:id/location_bar_edit_text",
    )

    private fun domainVon(t: String): String? {
        var h = t.trim().lowercase().substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#')
        if (h.contains(' ') || h.isEmpty()) return null
        h = h.substringBefore(':').removePrefix("www.").removePrefix("m.").removePrefix("mobile.")
        if (!h.contains('.')) return null
        val teile = h.split('.')
        if (teile.size <= 2) return h
        val zwei = teile[teile.size - 2] in setOf("co", "com", "org", "net", "gov", "ac") && teile.last().length == 2
        return teile.takeLast(if (zwei) 3 else 2).joinToString(".")
    }

    private fun browserDomain(pkg: String): String? {
        val id = browser[pkg] ?: return null
        val root = try { rootInActiveWindow } catch (_: Exception) { null } ?: return null
        val n = root.findAccessibilityNodeInfosByViewId(id).firstOrNull() ?: return null
        return n.text?.toString()?.let { domainVon(it) }
    }

    private fun zaehlen() {
        jetzt = null
        if (::parken.isInitialized) parken.tick()
        if (aktiv()) {
            val pkg = vordergrundPaket()
            if (pkg != null && pkg !in ignorierte) {
                val dom = browserDomain(pkg)
                val key = if (dom != null) "web:$dom" else "app:${label(pkg)}"
                jetzt = key
                puffer[key] = (puffer[key] ?: 0) + tick
            }
        }
        sekSeitSenden += tick
        if (sekSeitSenden >= sendeAlle) {
            sekSeitSenden = 0
            senden()
        }
    }

    private fun speichern() {
        speicher.puffer = JSONObject(puffer as Map<*, *>).toString()
    }

    private fun senden() {
        if (!speicher.gekoppelt) return
        val kopie = HashMap(puffer)
        val j = jetzt
        val parkBericht = parken.berichtJson()
        val schutzBericht = try { schutz.bericht() } catch (_: Exception) { JSONObject().put("ok", false).put("gruende", org.json.JSONArray().put("Schutz-Prüfung fehlgeschlagen")) }
        val gesendet = HashSet<Long>()
        val fertig = parkBericht.optJSONArray("fertig")
        if (fertig != null) for (i in 0 until fertig.length()) gesendet.add(fertig.getJSONObject(i).optLong("von"))
        speichern()
        netz.execute {
            try {
                val a = Api.bericht(speicher, kopie, j, parkBericht, schutzBericht)
                if (a.status == 200 && a.json != null) {
                    handler.post {
                        for ((k, v) in kopie) {
                            val rest = (puffer[k] ?: 0) - v
                            if (rest > 0) puffer[k] = rest else puffer.remove(k)
                        }
                        speichern()
                        parken.bestaetigt(gesendet)
                    }
                    a.json.optJSONObject("parken")?.let { speicher.parkKonfig = it.toString() }
                    speicher.letzteSperren = (a.json.optJSONArray("sperren") ?: org.json.JSONArray()).toString()
                    speicher.bereichRegeln = (a.json.optJSONObject("bereichRegeln") ?: JSONObject()).toString()
                    a.json.optJSONObject("schutz")?.let {
                        speicher.schutzKonfig = it.toString()
                        try { schutz.listeAktualisieren() } catch (_: Exception) {}
                    }
                    speicher.letzterStatus = "gesendet " + java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.GERMAN).format(java.util.Date())
                } else if (a.status == 401) {
                    speicher.letzterStatus = "Token ungültig – bitte neu koppeln"
                } else {
                    speicher.letzterStatus = "Fehler ${a.status}"
                }
            } catch (e: Exception) {
                speicher.letzterStatus = "Zentrale nicht erreichbar (Tailscale an?)"
            }
        }
    }

    // ---------- Sperren ----------
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event != null && inspektorBis > System.currentTimeMillis()) {
            val ip = event.packageName?.toString()
            if (ip != null && ip != packageName) inspektorSammeln(ip)
            return
        }
        if (event == null || !::speicher.isInitialized) return
        val pkg = event.packageName?.toString() ?: return
        val nun = System.currentTimeMillis()
        if (nun - letzteAuswertung < 350) {
            // Nicht verwerfen: Ist das der letzte Wechsel auf dem Bildschirm, käme sonst keine Prüfung mehr
            nachpruefen(400)
            return
        }
        auswerten(pkg)
    }

    private val nachpruefung = Runnable {
        if (inspektorBis > System.currentTimeMillis()) return@Runnable
        val pkg = vordergrundPaket() ?: return@Runnable
        try { auswerten(pkg) } catch (_: Exception) {}
    }

    private fun nachpruefen(ms: Long) {
        handler.removeCallbacks(nachpruefung)
        handler.postDelayed(nachpruefung, ms)
    }

    private fun auswerten(pkg: String) {
        letzteAuswertung = System.currentTimeMillis()
        baumIds = null
        aktuellesPaket = pkg
        if (pkg in ignorierte) return
        // Fokus-Schutz (18+, SafeSearch, Browser, Einstellungen) gilt immer – auch ohne Kopplung und ohne Zentrale
        if (schutzPruefen(pkg)) return
        if (!speicher.gekoppelt) return
        // Handy geparkt (Pixel Stand): Spiele und die gewählten Apps (Standard: Snapchat, YouTube) sind gesperrt
        if (::parken.isInitialized && parken.blockiert(pkg, label(pkg))) {
            sperrenAktion { performGlobalAction(GLOBAL_ACTION_HOME); hinweis("Handy ist geparkt – ${label(pkg)} gesperrt") }
            return
        }
        val sperren = speicher.sperren()
        if (sperren.length() == 0) return
        val regeln = speicher.regeln()
        for (i in 0 until sperren.length()) {
            val s = sperren.getJSONObject(i)
            val typ = s.optString("typ")
            val wert = s.optString("wert")
            if (typ == "domain" && browser.containsKey(pkg)) {
                val dom = browserDomain(pkg)
                if (dom != null && (dom == wert || dom.endsWith(".$wert"))) {
                    sperrenAktion { performGlobalAction(GLOBAL_ACTION_HOME); hinweis("$wert ist gesperrt") }
                    return
                }
            }
            if (typ == "app" && appPasst(pkg, wert)) {
                sperrenAktion { performGlobalAction(GLOBAL_ACTION_HOME); hinweis("${label(pkg)} ist gesperrt") }
                return
            }
            if (typ == "bereich") {
                val r = regeln.optJSONObject(wert) ?: continue
                if (r.optString("paket") != pkg) continue
                val treffer = bereichTreffer(pkg, r)
                if (treffer != null) {
                    sperrenAktion { bereichAktion(pkg, treffer) }
                    return
                }
            }
        }
    }

    // ---------- Fokus-Schutz ----------
    private val einstellungsPakete = setOf(
        "com.android.settings", "com.google.android.packageinstaller", "com.android.packageinstaller",
        "com.google.android.permissioncontroller", "com.android.permissioncontroller",
    )
    private val sperrWoerter = listOf(
        "deinstallieren", "uninstall", "beenden erzwingen", "force stop", "deaktivieren", "deactivate", "verwenden", "use ",
        "speicher leeren", "clear storage", "daten löschen", "clear data", "administrator", "admin-app", "admin app", "bedienungshilfe", "accessibility",
    )

    /** Gibt true zurück, wenn der Schutz eingegriffen hat. */
    private fun schutzPruefen(pkg: String): Boolean {
        if (!::schutz.isInitialized) return false
        try {
            if (pkg in einstellungsPakete) {
                if (einstellungGesperrt()) {
                    sperrenAktion { performGlobalAction(GLOBAL_ACTION_BACK); hinweis("Fokus-Schutz: Diese Einstellung ist gesperrt") }
                    return true
                }
                return false
            }
            val istBrowser = browser.containsKey(pkg) || pkg in schutz.browserPakete()
            if (!istBrowser) return false
            if (pkg !in schutz.erlaubteBrowser) {
                sperrenAktion { performGlobalAction(GLOBAL_ACTION_HOME); hinweis("${label(pkg)} ist gesperrt – nur Chrome ist erlaubt (Fokus-Schutz)") }
                return true
            }
            val root = rootInActiveWindow ?: return false
            val urlId = browser[pkg]
            val urlKnoten = urlId?.let { root.findAccessibilityNodeInfosByViewId(it).firstOrNull() }
            if (urlKnoten == null) {
                // Keine Adressleiste = Einstellungen des Browsers: «Sicheres DNS» nicht ändern lassen.
                // Zeigt der Bildschirm eine Webseite (z. B. die als App installierte Zentrale), sind es keine Einstellungen.
                if (hatWebseite(root)) return false
                if (bildschirmTexte(root, 300).any { it.contains("sicheres dns") || it.contains("secure dns") }) {
                    sperrenAktion { performGlobalAction(GLOBAL_ACTION_BACK); hinweis("Fokus-Schutz: «Sicheres DNS» ist gesperrt") }
                    return true
                }
                return false
            }
            val text = urlKnoten.text?.toString()?.trim()?.lowercase().orEmpty()
            if (text.startsWith("chrome://flags") || text.startsWith("chrome://net-internals")) {
                sperrenAktion { performGlobalAction(GLOBAL_ACTION_BACK); hinweis("Fokus-Schutz: Diese Seite ist gesperrt") }
                return true
            }
            val host = hostVon(text)
            if (host != null && !schutz.dnsOk() && schutz.suchseiteOhneSchutz(host)) {
                sperrenAktion { performGlobalAction(GLOBAL_ACTION_BACK); hinweis("Ohne DNS-Schutz gesperrt: Tailscale einschalten (mit Tailscale-DNS) oder Privates DNS auf ${schutz.dnsName}") }
                return true
            }
            if (host != null && schutz.hostGesperrt(host)) {
                sperrenAktion { performGlobalAction(GLOBAL_ACTION_BACK); hinweis("Seite gesperrt (Fokus-Schutz)") }
                return true
            }
        } catch (_: Exception) {}
        return false
    }

    private fun hostVon(t: String): String? {
        if (t.isEmpty() || t.contains(' ')) return null
        val h = t.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#').substringBefore(':').trimEnd('.')
        return if (h.contains('.')) h else null
    }

    /** Einstellungsseiten, mit denen man den Schutz ausschalten oder die App entfernen könnte. */
    private fun einstellungGesperrt(): Boolean {
        val root = rootInActiveWindow ?: return false
        val texte = bildschirmTexte(root, 400)
        // «Privates DNS» bleibt änderbar (sonst sperrt man sich bei einem DNS-Problem ganz aus dem Internet aus).
        // Wer es ändert, verliert sofort alle Browser und die Zentrale meldet es – das genügt als Schutz.
        // Solange der Schutz nicht vollständig eingerichtet ist (Geräteadministrator aus), nichts weiter sperren
        if (!schutz.adminAktiv()) return false
        val unsere = texte.any { it == "fokus" || it.contains("fokus (zentrale)") }
        if (!unsere) return false
        return texte.any { t -> sperrWoerter.any { t.contains(it) } }
    }

    private fun hatWebseite(root: AccessibilityNodeInfo): Boolean {
        var anzahl = 0
        fun gehen(n: AccessibilityNodeInfo?, tiefe: Int): Boolean {
            if (n == null || anzahl > 400 || tiefe > 30) return false
            anzahl++
            if (n.className?.toString() == "android.webkit.WebView") return true
            for (i in 0 until n.childCount) if (gehen(n.getChild(i), tiefe + 1)) return true
            return false
        }
        return gehen(root, 0)
    }

    private fun bildschirmTexte(root: AccessibilityNodeInfo, max: Int): List<String> {
        val r = ArrayList<String>()
        var anzahl = 0
        fun gehen(n: AccessibilityNodeInfo?, tiefe: Int) {
            if (n == null || anzahl > max || tiefe > 30) return
            anzahl++
            n.text?.toString()?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }?.let { r.add(it) }
            n.contentDescription?.toString()?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }?.let { r.add(it) }
            for (i in 0 until n.childCount) gehen(n.getChild(i), tiefe + 1)
        }
        gehen(root, 0)
        return r
    }

    private fun appPasst(pkg: String, wert: String): Boolean {
        val w = wert.lowercase()
        return w.isNotEmpty() && (label(pkg).lowercase().contains(w) || pkg.lowercase().contains(w))
    }

    private fun sperrenAktion(f: () -> Unit) {
        val nun = System.currentTimeMillis()
        if (nun - letzteAktion < 1200) { nachpruefen(1250 - (nun - letzteAktion)); return }
        letzteAktion = nun
        f()
    }

    private var aktuellesPaket = ""

    private fun hinweis(text: String) {
        try {
            if (::speicher.isInitialized) {
                val zeit = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.GERMANY).format(java.util.Date())
                speicher.sperrGrund = "$zeit  $aktuellesPaket (${label(aktuellesPaket)})\n$text"
            }
        } catch (_: Exception) {}
        val nun = System.currentTimeMillis()
        if (nun - letzterHinweis < 5000) return
        letzterHinweis = nun
        handler.post { Toast.makeText(this, text, Toast.LENGTH_SHORT).show() }
    }

    /** Die Erkennung, die auf den aktuellen Bildschirm passt: zuerst «weitere», dann die Hauptregel. Sonst null. */
    private fun bereichTreffer(pkg: String, r: JSONObject): JSONObject? {
        val weitere = r.optJSONArray("weitere")
        if (weitere != null) for (i in 0 until weitere.length()) {
            val w = weitere.optJSONObject(i) ?: continue
            if (bereichAktiv(pkg, w)) return w
        }
        return if (bereichAktiv(pkg, r)) r else null
    }

    private fun bereichAktiv(pkg: String, r: JSONObject): Boolean {
        val root = rootInActiveWindow ?: return false
        if (root.packageName?.toString() != pkg) return false
        val ids = r.optJSONArray("ids") ?: return false
        val selected = r.optBoolean("selected", false)
        for (i in 0 until ids.length()) {
            val nodes = root.findAccessibilityNodeInfosByViewId("$pkg:id/${ids.getString(i)}")
            if (nodes.any { !selected || it.isSelected }) return true
        }
        if (!r.optBoolean("baum", false)) return false
        val baum = baumIds ?: baumSammeln(root).also { baumIds = it }
        return (0 until ids.length()).any { (if (selected) "*" else "") + ids.getString(it) in baum }
    }

    /** IDs des aktuellen Bildschirms, pro Auswertung nur einmal gesammelt. «*id» = Element ist ausgewählt. */
    private var baumIds: Set<String>? = null

    /** Liest alle IDs aus dem Element-Baum (gleich wie der Inspektor). Manche Apps vergeben IDs, die die Android-Suche nicht kennt. */
    private fun baumSammeln(root: AccessibilityNodeInfo): Set<String> {
        val r = HashSet<String>()
        var anzahl = 0
        fun gehen(n: AccessibilityNodeInfo?, tiefe: Int) {
            if (n == null || anzahl > 1500 || tiefe > 40) return
            anzahl++
            val id = n.viewIdResourceName?.substringAfter(":id/")
            if (id != null) { r.add(id); if (n.isSelected) r.add("*$id") }
            for (i in 0 until n.childCount) gehen(n.getChild(i), tiefe + 1)
        }
        gehen(root, 0)
        return r
    }

    private fun bereichAktion(pkg: String, r: JSONObject) {
        val a = r.optJSONObject("aktion")
        val id = a?.optString("id").orEmpty()
        when (a?.optString("typ")) {
            "klick" -> if (idKlicken(pkg, id)) { hinweis("Bereich gesperrt"); return }
            "zurueck_klick" -> {
                // Zuerst den Player schliessen, danach zum Ziel (z. B. Chat) wechseln
                performGlobalAction(GLOBAL_ACTION_BACK)
                handler.postDelayed({ try { if (vordergrundPaket() == pkg) idKlicken(pkg, id) } catch (_: Exception) {} }, 600)
                hinweis("Bereich gesperrt")
                return
            }
        }
        performGlobalAction(GLOBAL_ACTION_BACK)
        hinweis("Bereich gesperrt")
    }

    private fun idKlicken(pkg: String, id: String): Boolean {
        val ziel = rootInActiveWindow?.findAccessibilityNodeInfosByViewId("$pkg:id/$id")?.firstOrNull() ?: return false
        return klicken(ziel)
    }

    private fun klicken(n: AccessibilityNodeInfo): Boolean {
        var k: AccessibilityNodeInfo? = n
        var tiefe = 0
        while (k != null && tiefe < 6) {
            if (k.isClickable) return k.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            k = k.parent
            tiefe++
        }
        return false
    }
}
