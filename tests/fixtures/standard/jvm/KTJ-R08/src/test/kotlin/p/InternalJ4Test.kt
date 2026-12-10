package p

import org.junit.Test

class InternalJ4Test {
    @Test
    internal fun i() {
        Sut.work()
    }

    @Test
    fun pub() {
        Sut.work()
    }
}
