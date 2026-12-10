package p

import kotlin.test.Test

abstract class Base {
    @Test
    fun saves() { Sut.work() }
}

class Holder {
    private class PrivSub : Base() {
    }
    inner class InnerSub : Base() {
    }
    class StaticSub : Base() {
    }
}

class OkSub : Base() {
}
