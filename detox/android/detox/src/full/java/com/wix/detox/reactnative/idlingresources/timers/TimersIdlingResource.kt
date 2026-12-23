package com.wix.detox.reactnative.idlingresources.timers

import android.annotation.SuppressLint
import android.view.Choreographer
import androidx.test.espresso.IdlingResource
import com.facebook.react.bridge.ReactContext
import com.wix.detox.reactnative.idlingresources.DetoxIdlingResource

const val BUSY_WINDOW_THRESHOLD: Long = 1500L

class TimersIdlingResource @JvmOverloads constructor(
    reactContext: ReactContext,
    private val getChoreographer: () -> Choreographer = { Choreographer.getInstance() }
) : DetoxIdlingResource(), Choreographer.FrameCallback {

    // TimingModule was removed in React Native 0.89 (New Architecture-only);
    // both the module lookup and its method are reflective so this legacy
    // resource still compiles against versions where the class is absent.
    // It is only ever instantiated by the old-architecture factory strategy.
    private val timingModule: Any? = try {
        val clazz = Class.forName("com.facebook.react.modules.core.TimingModule")
        val getter = reactContext.javaClass.methods.firstOrNull { method ->
            method.name == "getNativeModule" && method.parameterTypes.contentEquals(arrayOf(Class::class.java))
        }
        getter?.invoke(reactContext, clazz)
    } catch (e: Throwable) {
        null
    }

    override fun getName(): String = this.javaClass.name
    override fun getDebugName(): String = "timers"
    override fun getBusyHint(): Map<String, Any>? = null

    override fun registerIdleTransitionCallback(callback: IdlingResource.ResourceCallback?) {
        super.registerIdleTransitionCallback(callback)
        getChoreographer().postFrameCallback(this)
    }

    override fun onUnregistered() {
        super.onUnregistered()
        getChoreographer().removeFrameCallback(this)
    }

    private fun hasActiveTimersInRange(module: Any): Boolean = try {
        val method = module.javaClass.getMethod("hasActiveTimersInRange", Long::class.javaPrimitiveType)
        method.invoke(module, BUSY_WINDOW_THRESHOLD) as? Boolean ?: false
    } catch (e: Throwable) {
        false
    }

    @SuppressLint("VisibleForTests")
    override fun checkIdle(): Boolean {
        val module = timingModule
        val isIdle = module == null || !hasActiveTimersInRange(module)

        if (isIdle) {
            notifyIdle()
        } else {
            getChoreographer().postFrameCallback(this)
        }

        return isIdle
    }

    override fun doFrame(frameTimeNanos: Long) {
        isIdleNow
    }
}
