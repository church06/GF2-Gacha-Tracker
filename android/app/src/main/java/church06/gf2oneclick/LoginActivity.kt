package church06.gf2oneclick

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.os.Bundle
import android.os.Message
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * Official HaoPlay login page (same as in-game: Google / Apple / email).
 * Returns the SDK's account JSON to MainActivity in memory only; all web login state is wiped afterwards.
 */
class LoginActivity : Activity() {
    companion object {
        private const val BRIDGE_URL = "https://platform.17996cdn.net/assets/html/pages/pn_unity_sdk_bridge.html"
        private const val BRIDGE_ORIGIN = "https://platform.17996cdn.net"
        // Pages the login flow may navigate to (publisher SDK and identity providers).
        private val ALLOWED = Regex("^(?:[a-z0-9-]+\\.)*(?:17996cdn\\.net|17996cdn\\.com|17995cdn\\.com|17996api\\.net|17996api\\.com|haoplay\\.com|weplaysoft\\.com|google\\.com|gstatic\\.com|googleusercontent\\.com|googleapis\\.com|youtube\\.com|apple\\.com|cdn-apple\\.com|facebook\\.com|fbcdn\\.net)$|^(?:[a-z0-9-]+\\.)*google\\.(?:[a-z]{2,3}|co\\.[a-z]{2}|com\\.[a-z]{2})$")
        @Volatile private var result: String? = null
        fun takeResult(): String? { val r = result; result = null; return r }

        /** The login page runs in its own WebView profile: deleting it removes cookies, all site storage and cache at once. */
        private const val PROFILE = "gf2-official-login"
        val profilesSupported: Boolean get() = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

        /** Deletes the login profile. Returns false while a login WebView still uses it (caller retries later). Main thread only. */
        fun deleteLoginProfile(): Boolean =
            try { androidx.webkit.ProfileStore.getInstance().deleteProfile(PROFILE); true } catch (_: IllegalStateException) { false }

        /** Removes web login state. With profiles: delete the whole login profile; otherwise best-effort cleanup of the default profile. */
        fun wipeWebLoginState(context: android.content.Context) {
            if (profilesSupported) { deleteLoginProfile(); return }
            legacyWipe(context)
        }

        private fun legacyWipe(context: android.content.Context) {
            val cookies = CookieManager.getInstance()
            cookies.removeAllCookies { cookies.flush() }
            WebStorage.getInstance().getOrigins { origins ->
                for (o in origins.keys) { val origin = o.toString(); if (!origin.startsWith(MainActivity.ORIGIN)) WebStorage.getInstance().deleteOrigin(origin) }
            }
            runCatching { WebView(context).apply { clearCache(true); destroy() } }
        }
    }

    private lateinit var web: WebView
    private var done = false
    private val popups = mutableListOf<Pair<Dialog, WebView>>()

    private val shim = """
        window.AppId = 2088100; window.Language = "cn"; window.VCode = ""; window.GUID = "";
        window.HPSDKLoginSuccess = function (s) { GF2Login.postMessage(String(s)); };
        window.OnInited = function () { setTimeout(function () { try { PnJS.signIn(); } catch (e) {} }, 800); };
    """.trimIndent()

    private fun allowed(url: android.net.Uri): Boolean = url.scheme == "https" && url.userInfo == null && ALLOWED.matches(url.host.orEmpty().lowercase())

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(view: WebView) {
        val s = view.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.javaScriptCanOpenWindowsAutomatically = true
        s.setSupportMultipleWindows(true)
        s.allowFileAccess = false
        s.allowContentAccess = false
        s.userAgentString = s.userAgentString.replace("; wv", "").replace(Regex("Version/\\d+\\.\\d+ "), "")
        if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) WebSettingsCompat.setRequestedWithHeaderOriginAllowList(s, emptySet())
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        view.setDownloadListener { _, _, _, _, _ -> }   // no downloads
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean = !allowed(r.url)
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(v: WebView, isDialog: Boolean, userGesture: Boolean, resultMsg: Message): Boolean {
                val child = WebView(this@LoginActivity)
                if (profilesSupported) WebViewCompat.setProfile(child, PROFILE)
                configure(child)
                val dialog = Dialog(this@LoginActivity, android.R.style.Theme_DeviceDefault_Light_NoActionBar)
                dialog.setContentView(child)
                child.webChromeClient = object : WebChromeClient() {
                    override fun onCloseWindow(w: WebView) { dialog.dismiss() }
                    override fun onPermissionRequest(request: android.webkit.PermissionRequest) { request.deny() }
                }
                dialog.setOnDismissListener { child.destroy(); popups.removeAll { it.first === dialog } }
                popups += dialog to child
                dialog.show()
                (resultMsg.obj as WebView.WebViewTransport).webView = child
                resultMsg.sendToTarget()
                return true
            }
            override fun onPermissionRequest(request: android.webkit.PermissionRequest) { request.deny() }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        wipeWebLoginState(this)   // start every login from a clean state
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(24, 8, 8, 8) }
        bar.addView(TextView(this).apply { text = "官方登入：請選擇與遊戲內相同的登入方式；建議先關閉遊戲，登入可能讓遊戲需要重新登入"; textSize = 14f }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        bar.addView(Button(this).apply { text = "取消"; setOnClickListener { finishWith(null) } })
        web = WebView(this)
        if (profilesSupported) WebViewCompat.setProfile(web, PROFILE)   // isolated cookies / storage / cache
        configure(web)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            bar.addView(TextView(this).apply { text = "此裝置的 WebView 版本過舊，請更新 Android System WebView" })
        } else {
            // Only the official bridge page (main frame) can hand back the login result.
            WebViewCompat.addWebMessageListener(web, "GF2Login", setOf(BRIDGE_ORIGIN)) { _, message, origin, isMainFrame, _ ->
                if (isMainFrame && origin.toString() == BRIDGE_ORIGIN) finishWith(message.data)
            }
            WebViewCompat.addDocumentStartJavaScript(web, shim, setOf(BRIDGE_ORIGIN))
        }
        root.addView(bar)
        root.addView(web, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.setOnApplyWindowInsetsListener { v, insets ->
            val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom); insets
        }
        setContentView(root)
        web.loadUrl(BRIDGE_URL)
    }

    private fun finishWith(raw: String?) {
        if (done) return
        done = true
        result = raw?.takeIf { it.length <= 64 * 1024 }
        setResult(if (result != null) RESULT_OK else RESULT_CANCELED)
        wipeWebLoginState(this)   // do not rely on onDestroy alone (the process may be killed)
        finish()
    }

    override fun onDestroy() {
        for ((dialog, _) in popups.toList()) dialog.dismiss()
        web.destroy()
        super.onDestroy()
        if (!done) result = null
        // The profile can only be deleted once no WebView uses it any more: retry briefly after destruction.
        val app = applicationContext
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        var tries = 0
        fun attempt() { if (!profilesSupported) { wipeWebLoginState(app); return }; if (!deleteLoginProfile() && ++tries < 20) handler.postDelayed({ attempt() }, 250) }
        handler.postDelayed({ attempt() }, 100)
    }
}
