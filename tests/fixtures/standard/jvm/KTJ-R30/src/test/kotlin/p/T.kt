package p

import kotlin.test.Test

class K {
    @Test
    fun t(x: Int) {
        Sut.work()
    }

    @Test
    fun ok() {
        Sut.work()
    }
}
