package p

import org.junit.jupiter.api.Test

class SynTest {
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
