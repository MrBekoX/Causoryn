package p

import org.junit.jupiter.api.Test

abstract class A {
    internal abstract fun r()
}

class C : A() {
    @Test
    public override fun r() {
        Sut.work()
    }
}
