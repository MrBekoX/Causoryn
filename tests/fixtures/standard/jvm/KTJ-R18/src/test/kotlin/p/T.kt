package p

import org.testng.annotations.Test

abstract class A {
    internal abstract fun r()
}

abstract class B : A() {
    override fun r() {
    }
}

class C : B() {
    @Test
    override fun r() {
        Sut.work()
    }
}
