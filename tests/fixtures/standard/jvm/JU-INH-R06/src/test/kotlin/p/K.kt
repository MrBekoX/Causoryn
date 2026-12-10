package p

import kotlin.test.Test

abstract class Base {
    @Test
    fun saves() { Sut.work() }
}

class Holder {
    inner class InnerSub : Base() {
    }
}
