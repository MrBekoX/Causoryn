package p

import org.junit.jupiter.api.Test

@JvmInline
value class Id(val v: Int)

class ExtTest {
    @Test
    fun Int.ext() {
        Sut.work()
    }

    @Test
    fun Id.extOnValue() {
        Sut.work()
    }

    @Test
    fun plain() {
        Sut.work()
    }
}
