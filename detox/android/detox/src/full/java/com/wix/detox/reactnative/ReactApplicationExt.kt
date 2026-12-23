package com.wix.detox.reactnative

import android.annotation.SuppressLint
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceManager
import com.facebook.react.bridge.ReactContext


fun ReactApplication.getInstanceManagerSafe(): ReactInstanceManager {
    return reactNativeHost.reactInstanceManager
        ?: throw RuntimeException("ReactInstanceManager is null!")
}

@SuppressLint("VisibleForTests")
fun ReactApplication.getCurrentReactContext(): ReactContext? {
    return if (isFabricEnabled() || ReactNativeInfo.isNewArchitectureOnlyVersion()) {
        reactHost?.currentReactContext
    } else {
        getInstanceManagerSafe().currentReactContext
    }
}

fun ReactApplication.getCurrentReactContextSafe(): ReactContext {
    return getCurrentReactContext()
        ?: throw RuntimeException("ReactContext is null!")
}

/**
 * A method to check if Fabric is enabled in the React Native application.
 * On New Architecture-only versions (RN 0.84+) this short-circuits without
 * reading DefaultNewArchitectureEntryPoint.fabricEnabled, which React Native
 * 0.89 removed; the field is read reflectively so this still compiles against
 * versions where it does not exist.
 */
fun isFabricEnabled(): Boolean {
    if (ReactNativeInfo.isNewArchitectureOnlyVersion()) {
        return true
    }
    return try {
        val clazz = Class.forName("com.facebook.react.defaults.DefaultNewArchitectureEntryPoint")
        clazz.getDeclaredField("fabricEnabled").getBoolean(null)
    } catch (e: Throwable) {
        true
    }
}
