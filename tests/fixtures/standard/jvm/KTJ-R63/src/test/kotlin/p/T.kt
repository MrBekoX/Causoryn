package p

import kotlin.test.Test

abstract class BaseTest {
    @Test
    fun common() {
        Sut.work()
    }

    @Test
    protected fun guarded() {
        Sut.work()
    }
}

class SubTest : BaseTest() {
    @Test
    fun own() {
        Sut.work()
    }
}
