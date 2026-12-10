package p

import org.testng.annotations.Test

@Test(enabled = false)
class MemRepoTest : AbstractRepoTest() {
  override fun saves() { }
}
