package p

import org.junit.jupiter.api.Test

object ObjTest {
    @Test
    fun plain() {
        Sut.work()
    }

    @Test
    @JvmStatic
    fun stat() {
        Sut.work()
    }
}
