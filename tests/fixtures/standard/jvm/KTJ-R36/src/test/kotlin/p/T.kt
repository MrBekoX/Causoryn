package p

import org.testng.annotations.Test
import org.testng.annotations.BeforeMethod

@Test
class T : Base() {
    override fun seed() {
        Sut.work()
    }

    fun runs() {
        Sut.work()
    }
}
