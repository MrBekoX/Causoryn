package p

import kotlin.test.Test

abstract class A {
    protected abstract fun r()
}

class C : A() {
    @Test
    protected override fun r() {
        Sut.work()
    }
}
