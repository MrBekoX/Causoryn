package p
import org.springframework.web.bind.annotation.*

class Outer {
  @RestController
  @RequestMapping("/n")
  class Inner {
    @GetMapping("/x") fun x(): String = ""
  }
}
