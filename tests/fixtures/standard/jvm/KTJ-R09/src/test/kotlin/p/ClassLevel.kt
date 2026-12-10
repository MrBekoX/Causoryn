package p

import org.testng.annotations.Test

@Test
internal class ClassLevel {
    fun pub() {
        Sut.work()
    }

    internal fun intl() {
        Sut.work()
    }

    @PublishedApi
    internal fun published() {
        Sut.work()
    }

    @JvmName("renamedOnJvm")
    fun renamed() {
        Sut.work()
    }

    private fun priv() {
        Sut.work()
    }
}
