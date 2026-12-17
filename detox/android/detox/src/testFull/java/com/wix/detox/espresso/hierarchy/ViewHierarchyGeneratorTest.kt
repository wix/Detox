package com.wix.detox.espresso.hierarchy

import android.os.Looper
import android.webkit.WebView
import androidx.test.platform.app.InstrumentationRegistry
import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import java.util.concurrent.Callable
import java.util.concurrent.Executors

private const val TEST_TIMEOUT_MS = 30_000L

@RunWith(RobolectricTestRunner::class)
class ViewHierarchyGeneratorTest {

    /**
     * Robolectric's web view records the script and never invokes the callback, which is how a
     * web view that is being torn down behaves on a device.
     */
    @Test(timeout = TEST_TIMEOUT_MS)
    fun `should not wait forever for a web view that never returns its html`() {
        val webView = WebView(InstrumentationRegistry.getInstrumentation().targetContext)

        val xml = generateXmlOffTheMainThread(webView)

        assertThat(xml).contains("<WebView")
        assertThat(xml).contains(WEB_VIEW_HTML_UNAVAILABLE)
    }

    /** Detox generates the hierarchy on its own thread, and the generator hops to the main thread for web views. */
    private fun generateXmlOffTheMainThread(webView: WebView): String {
        val executor = Executors.newSingleThreadExecutor()
        try {
            val xml = executor.submit(Callable {
                ViewHierarchyGenerator.generateXml(webView, shouldInjectTestIds = false)
            })
            while (!xml.isDone) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            return xml.get()
        } finally {
            executor.shutdownNow()
        }
    }
}
