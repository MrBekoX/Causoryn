package p

import kotlin.test.Test

abstract class Base {
    @Test
    fun t() {
        Sut.work()
    }
}

object O : Base()
