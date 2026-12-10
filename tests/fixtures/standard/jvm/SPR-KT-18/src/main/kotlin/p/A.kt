package p
import org.springframework.web.bind.annotation.*

@RestController
class A {
  @RequestMapping("/any") fun any(): String = ""
  @RequestMapping("/h", method = [RequestMethod.HEAD]) fun h() {}
}
