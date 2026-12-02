package com.wix.detox.reactnative

import android.annotation.SuppressLint
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceManager
import com.facebook.react.bridge.ReactContext
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint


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
 * On New Architecture only versions this doesn't read [DefaultNewArchitectureEntryPoint.fabricEnabled],
 * which React Native 0.89 removed.
 */
fun isFabricEnabled(): Boolean {
    return ReactNativeInfo.isNewArchitectureOnlyVersion() || DefaultNewArchitectureEntryPoint.fabricEnabled
}
