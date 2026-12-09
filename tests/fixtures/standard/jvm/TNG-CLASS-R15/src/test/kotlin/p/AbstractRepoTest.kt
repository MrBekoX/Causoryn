package p

import org.testng.annotations.Test

@Test
abstract class AbstractRepoTest {
  open fun saves() { Sut.work() }
  open fun reads() { Sut.work() }
}
