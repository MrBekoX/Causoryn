package p

import org.junit.jupiter.api.Test

private class PrivateTopTest {
    @Test
    fun privTop() { Sut.work() }
}

class KHolderTest {
    @Test
    fun top() { Sut.work() }

    private class Hidden {
        @Test
        fun hidden() { Sut.work() }
    }
}
