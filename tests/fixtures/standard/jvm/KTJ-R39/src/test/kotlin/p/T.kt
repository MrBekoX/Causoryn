package p

import org.testng.annotations.Test
import org.testng.annotations.BeforeMethod

import q.Lib

@Test
class T : Lib() {
    override fun seed() {
        Sut.work()
    }

    fun runs() {
        Sut.work()
    }
}
