package com.wix.detox.reactnative

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ReactApplicationExtTest {
    @Test
    fun `should report Fabric as enabled on New Architecture only versions without loading the entry point`() {
        assertThat(ReactNativeInfo.isNewArchitectureOnlyVersion()).isTrue()

        assertThat(isFabricEnabled()).isTrue()
    }
}
