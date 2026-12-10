package p

import org.junit.jupiter.api.Nested
import org.junit.jupiter.api.Test

class OuterTest {
    @Test
    fun top() { Sut.work() }

    @Nested
    inner class WithInner {
        @Test
        fun a() { Sut.work() }
    }

    @Nested
    class NoInner {
        @Test
        fun b() { Sut.work() }
    }

    inner class Forgot {
        @Test
        fun c() { Sut.work() }
    }
}
