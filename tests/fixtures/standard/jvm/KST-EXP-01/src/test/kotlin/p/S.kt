package p
import io.kotest.core.spec.style.*

class S : ExpectSpec({
  context("c") {
    expect("e") { }
  }
  expect("top") { }
})
