package p

import org.testng.annotations.Test

class SynNgTest {
    @Test
    @JvmSynthetic
    fun syn() {
        Sut.work()
    }

    @Test
    inline fun <reified T> reif() {
        Sut.work()
    }

    @Test
    fun plain() {
        Sut.work()
    }
}
