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
    private val pool = Executors.newFixedThreadPool(4)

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
        if (b.file.exists() && b.file.isFile) b.file.delete()
        if (!a.file.renameTo(b.file)) throw FsError("EIO", "Rename failed")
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
            "http" -> pool.execute { host.deliver(id, guard { http(args) }) }
            "login" -> host.runOnUiThread { host.startLogin { raw -> host.deliver(id, if (raw != null) ok(raw) else fail("ECANCELED", "已關閉登入視窗")) } }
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

    // Only official game / passport endpoints and the GitHub data source may be contacted.
    private val allowedHosts = Regex("^(?:[a-z0-9-]+\\.)*(?:haoplay\\.com|17996api\\.net|17996api\\.com|sunborngame\\.com|raw\\.githubusercontent\\.com|api\\.github\\.com)$")

    private fun http(args: JSONObject): JSONObject {
        val url = URL(args.getString("url"))
        if (url.protocol != "https" || !allowedHosts.matches(url.host.lowercase()) || url.userInfo != null) throw FsError("EACCES", "Host not allowed: ${url.host}")
        val conn = url.openConnection() as HttpURLConnection
        conn.requestMethod = args.optString("method", "GET")
        conn.instanceFollowRedirects = false   // redirects are never followed with credentials
        conn.connectTimeout = 20000; conn.readTimeout = 30000
        args.optJSONObject("headers")?.let { h -> for (k in h.keys()) conn.setRequestProperty(k, h.getString(k)) }
        val body = args.optString("body", "")
        if (body.isNotEmpty() && !args.isNull("body")) { conn.doOutput = true; conn.outputStream.use { it.write(unb64(body)) } }
        val status = conn.responseCode
        if (status in 300..399 && args.optString("redirect") == "error") throw FsError("EREDIRECT", "Redirect blocked")
        val stream = if (status >= 400) conn.errorStream else conn.inputStream
        val bytes = stream?.use { s -> ByteArrayOutputStream().also { s.copyTo(it) }.toByteArray() } ?: ByteArray(0)
        val headers = JSONObject()
        conn.headerFields.forEach { (k, v) -> if (k != null && v.isNotEmpty()) headers.put(k, v.joinToString(", ")) }
        conn.disconnect()
        return JSONObject().put("status", status).put("headers", headers).put("body", b64(bytes))
    }
}
