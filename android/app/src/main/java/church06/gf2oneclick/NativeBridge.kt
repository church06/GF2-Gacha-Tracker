package church06.gf2oneclick

import android.content.Intent
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Native side of the JS files in android-host. Exposed to the app WebView only (it never navigates away from the app origin).
 * Sync methods return JSON {ok, value} / {ok:false, code, error}. Async results are delivered via host.deliver().
 */
class NativeBridge(private val host: MainActivity) {
    private val dataRoot: File = File(host.filesDir, "userdata").apply { mkdirs() }
    private val docs = ConcurrentHashMap<String, Uri>()
    private val pool = Executors.newFixedThreadPool(8)
    private val activeConnections = ConcurrentHashMap<Int, HttpURLConnection>()
    private val cancelled = ConcurrentHashMap.newKeySet<Int>()

    // ---------- helpers ----------
    private fun ok(value: Any?): String = JSONObject().put("ok", true).put("value", value ?: JSONObject.NULL).toString()
    private fun fail(code: String, message: String?): String = JSONObject().put("ok", false).put("code", code).put("error", message ?: code).toString()
    private inline fun guard(block: () -> Any?): String = try { ok(block()) } catch (e: FsError) { fail(e.code, e.message) } catch (e: FileNotFoundException) { fail("ENOENT", e.message) } catch (e: Exception) { fail("EIO", e.message) }
    class FsError(val code: String, message: String) : Exception(message)

    private sealed class Target {
        data class Data(val file: File) : Target()
        data class Asset(val path: String) : Target()
        data class Doc(val uri: Uri) : Target()
    }

    private fun resolve(path: String): Target {
        if (path.startsWith("saf:")) return Target.Doc(docs[path] ?: throw FsError("ENOENT", "Unknown document"))
        val clean = path.replace('\\', '/')
        if (clean == "/data" || clean.startsWith("/data/")) {
            val file = File(dataRoot, clean.removePrefix("/data").trimStart('/')).canonicalFile
            if (file != dataRoot.canonicalFile && !file.path.startsWith(dataRoot.canonicalPath + File.separator)) throw FsError("EACCES", "Outside app data")
            return Target.Data(file)
        }
        if (clean == "/app" || clean.startsWith("/app/")) {
            val rel = clean.removePrefix("/app").trimStart('/')
            if (rel.split('/').any { it == ".." }) throw FsError("EACCES", "Invalid asset path")
            return Target.Asset(rel)
        }
        throw FsError("EACCES", "Path not allowed")
    }

    private fun assetExists(rel: String): Boolean = try { host.assets.open(rel).close(); true } catch (_: Exception) { (host.assets.list(rel)?.isNotEmpty() == true) }
    private fun readAll(stream: java.io.InputStream): ByteArray = stream.use { it.readBytes() }
    private fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)
    private fun unb64(text: String?): ByteArray = if (text.isNullOrEmpty()) ByteArray(0) else Base64.decode(text, Base64.NO_WRAP)

    // ---------- fs ----------
    @JavascriptInterface fun fsExists(path: String): String = guard {
        when (val t = resolve(path)) { is Target.Data -> t.file.exists(); is Target.Asset -> assetExists(t.path); is Target.Doc -> true }
    }

    @JavascriptInterface fun fsRead(path: String): String = guard {
        when (val t = resolve(path)) {
            is Target.Data -> { if (!t.file.isFile) throw FsError("ENOENT", "ENOENT: $path"); b64(t.file.readBytes()) }
            is Target.Asset -> b64(readAll(host.assets.open(t.path)))
            is Target.Doc -> b64(readAll(host.contentResolver.openInputStream(t.uri) ?: throw FsError("ENOENT", "Cannot open document")))
        }
    }

    @JavascriptInterface fun fsWrite(path: String, data: String?): String = guard {
        when (val t = resolve(path)) {
            is Target.Data -> { t.file.parentFile?.mkdirs(); t.file.writeBytes(unb64(data)); null }
            is Target.Doc -> { (host.contentResolver.openOutputStream(t.uri, "wt") ?: throw FsError("EIO", "Cannot write document")).use { it.write(unb64(data)) }; null }
            is Target.Asset -> throw FsError("EROFS", "Assets are read-only")
        }
    }

    @JavascriptInterface fun fsRename(from: String, to: String): String = guard {
        val a = resolve(from) as? Target.Data ?: throw FsError("EROFS", "Rename only in app data")
        val b = resolve(to) as? Target.Data ?: throw FsError("EROFS", "Rename only in app data")
        if (!a.file.exists()) throw FsError("ENOENT", "ENOENT: $from")
        b.file.parentFile?.mkdirs()
        // Atomic replace (same filesystem): the target is never missing in between.
        java.nio.file.Files.move(a.file.toPath(), b.file.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE)
        null
    }

    @JavascriptInterface fun fsRm(path: String, recursive: Boolean, force: Boolean): String = guard {
        val t = resolve(path) as? Target.Data ?: throw FsError("EROFS", "Delete only in app data")
        if (!t.file.exists()) { if (force) null else throw FsError("ENOENT", "ENOENT: $path") }
        else if (t.file.isDirectory && !recursive) throw FsError("EISDIR", "Is a directory")
        else { if (!(if (t.file.isDirectory) t.file.deleteRecursively() else t.file.delete())) throw FsError("EIO", "Delete failed"); null }
    }

    @JavascriptInterface fun fsMkdir(path: String, recursive: Boolean): String = guard {
        val t = resolve(path) as? Target.Data ?: throw FsError("EROFS", "mkdir only in app data")
        if (t.file.exists()) { if (!recursive) throw FsError("EEXIST", "EEXIST: $path") }
        else if (!(if (recursive) t.file.mkdirs() else t.file.mkdir())) throw FsError("ENOENT", "mkdir failed")
        null
    }

    @JavascriptInterface fun fsList(path: String): String = guard {
        val names = when (val t = resolve(path)) {
            is Target.Data -> (t.file.list() ?: throw FsError("ENOENT", "ENOENT: $path")).toList()
            is Target.Asset -> (host.assets.list(t.path) ?: emptyArray()).toList()
            is Target.Doc -> throw FsError("ENOTDIR", "Not a directory")
        }
        org.json.JSONArray(names)
    }

    @JavascriptInterface fun fsStat(path: String): String = guard {
        when (val t = resolve(path)) {
            is Target.Data -> {
                if (!t.file.exists()) throw FsError("ENOENT", "ENOENT: $path")
                JSONObject().put("file", t.file.isFile).put("dir", t.file.isDirectory).put("size", t.file.length()).put("mtime", t.file.lastModified())
            }
            is Target.Asset -> {
                val isFile = try { host.assets.open(t.path).use { true } } catch (_: Exception) { false }
                if (!isFile && host.assets.list(t.path).isNullOrEmpty()) throw FsError("ENOENT", "ENOENT: $path")
                JSONObject().put("file", isFile).put("dir", !isFile).put("size", 0).put("mtime", 0)
            }
            is Target.Doc -> JSONObject().put("file", true).put("dir", false).put("size", 0).put("mtime", 0)
        }
    }

    // ---------- crypto ----------
    @JavascriptInterface fun hash(alg: String, data: String?): String = guard {
        require(alg in setOf("MD5", "SHA-1", "SHA-256")) { "Unsupported hash" }
        b64(MessageDigest.getInstance(alg).digest(unb64(data)))
    }

    @JavascriptInterface fun hmac(alg: String, key: String?, data: String?): String = guard {
        val name = when (alg) { "SHA-1" -> "HmacSHA1"; "SHA-256" -> "HmacSHA256"; "MD5" -> "HmacMD5"; else -> throw IllegalArgumentException("Unsupported hmac") }
        val mac = Mac.getInstance(name)
        mac.init(SecretKeySpec(unb64(key).let { if (it.isEmpty()) ByteArray(1) else it }, name))
        b64(mac.doFinal(unb64(data)))
    }

    // Android Keystore AES-GCM key: never leaves secure hardware, cannot be exported or backed up.
    private val keyAlias = "gf2oneclick-session"
    private fun vaultKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        return gen.generateKey()
    }

    @JavascriptInterface fun ksAvailable(): String = guard { runCatching { vaultKey(); true }.getOrDefault(false) }

    @JavascriptInterface fun ksEncrypt(text: String): String = guard {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, vaultKey()) }
        val body = cipher.doFinal(text.toByteArray(Charsets.UTF_8))
        b64(cipher.iv + body)   // [12-byte IV][ciphertext+tag]
    }

    @JavascriptInterface fun ksDecrypt(data: String): String = guard {
        val bytes = unb64(data)
        require(bytes.size > 12) { "Invalid ciphertext" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, vaultKey(), GCMParameterSpec(128, bytes.copyOfRange(0, 12))) }
        String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
    }

    @JavascriptInterface fun appVersion(): String = guard { host.packageManager.getPackageInfo(host.packageName, 0).versionName }

    // ---------- async ----------
    @JavascriptInterface fun callAsync(id: Int, method: String, payload: String) {
        val args = runCatching { JSONObject(payload) }.getOrDefault(JSONObject())
        when (method) {
            "http" -> pool.execute {
                val out = try { ok(http(id, args)) }
                    catch (e: java.net.SocketTimeoutException) { fail("ETIMEDOUT", "連線逾時") }
                    catch (e: FsError) { fail(e.code, e.message) }
                    catch (e: Exception) { fail(if (cancelled.contains(id)) "ECANCELED" else "EIO", e.message) }
                finally { activeConnections.remove(id); cancelled.remove(id) }
                host.deliver(id, out)
            }
            // The passport JWT never reaches JavaScript: it is exchanged here and only the gacha token is returned.
            "login" -> {
                val region = args.optString("region", "jp")
                host.runOnUiThread {
                    host.startLogin { raw ->
                        if (raw == null) host.deliver(id, fail("ECANCELED", "已關閉登入視窗"))
                        else pool.execute { host.deliver(id, guard { exchangeLogin(raw, region) }) }
                    }
                }
            }
            "pickSave" -> host.runOnUiThread { host.pickSave(args.optString("name", "export.json")) { uri -> host.deliver(id, ok(uri?.let { register(it) })) } }
            "pickOpen" -> host.runOnUiThread { host.pickOpen { uri -> host.deliver(id, ok(uri?.let { register(it) })) } }
            "openUrl" -> host.runOnUiThread {
                val url = args.optString("url")
                if (url.startsWith("https://github.com/")) host.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                host.deliver(id, ok(null))
            }
            else -> host.deliver(id, fail("ENOSYS", "Unknown method"))
        }
    }

    private fun register(uri: Uri): String { val key = "saf:" + java.util.UUID.randomUUID(); docs[key] = uri; return key }

    @JavascriptInterface fun cancelAsync(id: Int) {
        cancelled.add(id)
        activeConnections.remove(id)?.let { c -> pool.execute { runCatching { c.disconnect() } } }
    }

    // Which requests may leave the app, per host:
    //  - game / passport hosts: GET or POST (login, token exchange, gacha records)
    //  - GitHub (data tables and artwork of the original project): GET only, original repository only, no credentials
    private val gameHosts = Regex("""^(?:[a-z0-9-]+\.)*(?:haoplay\.com|17996api\.net|17996api\.com|sunborngame\.com)$""")
    private fun checkRequest(url: URL, method: String, headers: JSONObject?) {
        if (url.protocol != "https" || url.userInfo != null || (url.port != -1 && url.port != 443)) throw FsError("EACCES", "Only https on the default port")
        val host = url.host.lowercase()
        when {
            gameHosts.matches(host) -> if (method != "GET" && method != "POST") throw FsError("EACCES", "Method not allowed")
            host == "raw.githubusercontent.com" || host == "api.github.com" -> {
                if (method != "GET") throw FsError("EACCES", "GitHub: GET only")
                val rawPath = java.net.URI(url.toString()).rawPath ?: ""
                if (rawPath.contains("%2e", true) || rawPath.contains("%2f", true) || rawPath.contains("%5c", true) ||
                    rawPath.split('/').any { it == ".." || it == "." }) throw FsError("EACCES", "GitHub: path not allowed")
                val path = java.net.URI(url.toString()).normalize().path ?: ""
                val okPath = if (host == "raw.githubusercontent.com") path.startsWith("/shrsheng/GF2-Gacha-Tracker/") else path.startsWith("/repos/shrsheng/GF2-Gacha-Tracker/")
                if (!okPath) throw FsError("EACCES", "GitHub: path not allowed")
                val allowedHeaders = setOf("accept", "user-agent", "cache-control", "if-none-match")
                headers?.keys()?.forEach { k -> if (k.lowercase() !in allowedHeaders) throw FsError("EACCES", "GitHub: header not allowed") }
            }
            else -> throw FsError("EACCES", "Host not allowed: $host")
        }
    }

    private val maxBody = 20 * 1024 * 1024

    // ---------- official login: JWT -> gacha token (native only; the JWT never reaches JavaScript) ----------
    private val regions = setOf("jp", "kr", "asia", "intl")

    private fun jwtUid(jwt: String): String? = runCatching {
        val part = jwt.split(".")[1]
        JSONObject(String(Base64.decode(part, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING))).opt("uid")?.toString()?.takeIf { it.isNotEmpty() }
    }.getOrNull()

    private fun findJwt(account: JSONObject): String? {
        val keys = listOf("jwt", "token", "access_token")
        fun pick(o: JSONObject): String? = keys.firstNotNullOfOrNull { k ->
            o.optString(k, "").takeIf { v -> v.length <= 8192 && v.count { it == '.' } == 2 && jwtUid(v) != null }
        }
        pick(account)?.let { return it }
        for (k in account.keys()) account.optJSONObject(k)?.let { child -> pick(child)?.let { return it } }
        return null
    }

    private fun exchangeLogin(raw: String, region: String): JSONObject {
        if (region !in regions) throw FsError("EINVAL", "不支援的伺服器")
        if (raw.length > 64 * 1024) throw FsError("EINVAL", "登入結果格式不正確")
        val account = runCatching { JSONObject(raw) }.getOrElse { throw FsError("EINVAL", "登入結果格式不正確") }
        val jwt = findJwt(account) ?: throw FsError("EINVAL", "登入結果中找不到通行證憑證")
        val body = JSONObject().put("os", 3).put("game_channel_id", 10001).put("uid", jwtUid(jwt))
            .put("game_name", "EXILIUM").put("jwt", jwt).toString()
        val url = URL("https://gf2-zoneinfo-$region.haoplay.com/passport/xindong_login")
        checkRequest(url, "POST", null)
        val conn = url.openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"; conn.instanceFollowRedirects = false
            conn.connectTimeout = 20000; conn.readTimeout = 30000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.doOutput = true
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            if (status != 200) throw FsError("EIO", "換取抽卡授權失敗（HTTP $status）")
            val data = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            val token = data.optJSONObject("data")?.optString("access_token").orEmpty()
            if (data.optInt("code", -1) != 0 || token.isEmpty()) throw FsError("EIO", "換取抽卡授權失敗（代碼 ${data.optInt("code", -1)}）")
            return JSONObject().put("gachaUrl", "https://gf2-gacha-record-$region.haoplay.com/list").put("accessToken", token)
        } finally { conn.disconnect() }
    }

    private fun hasLineBreak(text: String) = text.any { it == '\r' || it == '\n' }

    private fun http(id: Int, args: JSONObject): JSONObject {
        val method = args.optString("method", "GET").uppercase()
        val headers = args.optJSONObject("headers")
        val hasCredentials = headers?.keys()?.asSequence()?.any { it.equals("Authorization", true) || it.equals("Cookie", true) } == true
        // Redirects are only followed for credential-free GET requests, within the same allowlist, at most 3 hops.
        val follow = args.optString("redirect") == "follow" && method == "GET" && !hasCredentials
        val body = if (args.isNull("body")) "" else args.optString("body", "")
        if (body.isNotEmpty() && method == "GET") throw FsError("EACCES", "GET with a body is not allowed")
        var url = URL(args.getString("url"))
        var hops = 0
        while (true) {
            checkRequest(url, method, headers)   // every hop is re-checked
            val conn = url.openConnection() as HttpURLConnection
            activeConnections[id] = conn
            try {
                // Register first, then check: a cancel arriving in between still finds and closes this connection.
                if (cancelled.contains(id)) throw FsError("ECANCELED", "Cancelled")
                conn.requestMethod = method
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 20000; conn.readTimeout = 30000
                headers?.let { h ->
                    for (k in h.keys()) {
                        val v = h.getString(k)
                        if (hasLineBreak(k) || hasLineBreak(v)) throw FsError("EACCES", "Invalid header")
                        conn.setRequestProperty(k, v)
                    }
                }
                if (body.isNotEmpty()) { conn.doOutput = true; conn.outputStream.use { it.write(unb64(body)) } }
                val status = conn.responseCode
                if (status in 300..399) {
                    val location = conn.getHeaderField("Location")
                    if (!follow || location == null || hops >= 3) throw FsError("EREDIRECT", "Redirect blocked")
                    url = URL(url, location); hops++
                    continue
                }
                val stream = if (status >= 400) conn.errorStream else conn.inputStream
                val bytes = stream?.use { s ->
                    val out = ByteArrayOutputStream(); val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = s.read(buf); if (n < 0) break
                        out.write(buf, 0, n)
                        if (out.size() > maxBody) throw FsError("EFBIG", "Response too large")
                    }
                    out.toByteArray()
                } ?: ByteArray(0)
                val respHeaders = JSONObject()
                conn.headerFields.forEach { (k, v) -> if (k != null && v.isNotEmpty()) respHeaders.put(k, v.joinToString(", ")) }
                return JSONObject().put("status", status).put("headers", respHeaders).put("body", b64(bytes))
            } finally {
                conn.disconnect()
                activeConnections.remove(id, conn)
            }
        }
    }
}
