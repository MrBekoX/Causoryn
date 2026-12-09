package p

import org.junit.jupiter.api.Test

import lib.Base

class C : Base() {
    @Test
    override fun r() {
        Sut.work()
    }
}
