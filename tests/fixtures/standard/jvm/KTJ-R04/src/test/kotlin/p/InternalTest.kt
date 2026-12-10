package p

import org.junit.jupiter.api.Test

class InternalTest {
    @Test
    internal fun i() {
        Sut.work()
    }

    @Test
    fun pub() {
        Sut.work()
    }
}
