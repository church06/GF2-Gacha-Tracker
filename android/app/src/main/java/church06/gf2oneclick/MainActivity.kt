package church06.gf2oneclick

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream

/**
 * Hosts the desktop UI (assets/src/index.html) plus the bundled desktop backend (assets/android-host.js).
 * The WebView only ever shows the app origin; everything else is opened natively.
 */
class MainActivity : Activity() {
    companion object {
        const val ORIGIN = "https://appassets.androidplatform.net"
        private const val REQ_LOGIN = 1
        private const val REQ_SAVE = 2
        private const val REQ_OPEN = 3
    }

    private lateinit var web: WebView
    private lateinit var bridge: NativeBridge
    private var loginCallback: ((String?) -> Unit)? = null
    private var docCallback: ((Uri?) -> Unit)? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        LoginActivity.wipeWebLoginState(this)   // clear anything a killed login session may have left behind
        val userAssets = File(filesDir, "userdata/data/assets").canonicalFile
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/app/", WebViewAssetLoader.AssetsPathHandler(this))
            // Only downloaded artwork is served from app data (never records or the encrypted session).
            .addPathHandler("/data/data/assets/") { path ->
                val file = File(userAssets, path).canonicalFile
                val ext = file.extension.lowercase()
                if (!file.path.startsWith(userAssets.path + File.separator) || !file.isFile || ext !in setOf("png", "webp", "jpg", "jpeg")) null
                else WebResourceResponse(if (ext == "jpg") "image/jpeg" else "image/$ext", null, FileInputStream(file))
            }
            .build()

        // Remote inspection only for debuggable (developer) builds, never for release builds.
        if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = false
        web.webChromeClient = WebChromeClient()   // enables alert()/confirm()
        web.webViewClient = object : WebViewClient() {
            // App-origin requests are answered locally only; anything not bundled gets a 404 instead of falling back to the network.
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)
                    ?: if (request.url.toString().startsWith("$ORIGIN/")) WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), java.io.ByteArrayInputStream(ByteArray(0))) else null
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !request.url.toString().startsWith("$ORIGIN/app/")   // never navigate away from the app
            // POST navigations skip shouldOverrideUrlLoading: stop any page that is not the app itself.
            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                if (url != null && !url.startsWith("$ORIGIN/app/")) { view.stopLoading(); view.loadUrl("$ORIGIN/app/src/index.html") }
            }
        }
        bridge = NativeBridge(this)
        web.addJavascriptInterface(bridge, "GF2Native")

        // Edge-to-edge: keep the UI clear of status / navigation bars.
        web.setOnApplyWindowInsetsListener { v, insets ->
            val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom); insets
        }
        setContentView(web)
        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl("$ORIGIN/app/src/index.html")
    }

    override fun onSaveInstanceState(outState: Bundle) { super.onSaveInstanceState(outState); web.saveState(outState) }

    @Deprecated("Activity back handling")
    override fun onBackPressed() { if (web.canGoBack()) web.goBack() else super.onBackPressed() }

    fun deliver(id: Int, json: String) = runOnUiThread {
        web.evaluateJavascript("window.__gf2Native && window.__gf2Native.resolve($id, ${JSONObject.quote(json)})", null)
    }

    fun startLogin(callback: (String?) -> Unit) {
        if (loginCallback != null) { callback(null); return }
        loginCallback = callback
        @Suppress("DEPRECATION")
        startActivityForResult(Intent(this, LoginActivity::class.java), REQ_LOGIN)
    }

    fun pickSave(name: String, callback: (Uri?) -> Unit) {
        if (docCallback != null) { callback(null); return }
        docCallback = callback
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json").putExtra(Intent.EXTRA_TITLE, name)
        @Suppress("DEPRECATION") startActivityForResult(intent, REQ_SAVE)
    }

    fun pickOpen(callback: (Uri?) -> Unit) {
        if (docCallback != null) { callback(null); return }
        docCallback = callback
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
        @Suppress("DEPRECATION") startActivityForResult(intent, REQ_OPEN)
    }

    @Deprecated("Activity result API")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_LOGIN -> {
                val raw = if (resultCode == RESULT_OK) LoginActivity.takeResult() else null
                loginCallback?.invoke(raw); loginCallback = null
            }
            REQ_SAVE, REQ_OPEN -> { docCallback?.invoke(if (resultCode == RESULT_OK) data?.data else null); docCallback = null }
        }
    }

    override fun onDestroy() { web.removeJavascriptInterface("GF2Native"); web.destroy(); super.onDestroy() }
}
