package p
import org.springframework.web.bind.annotation.*

@RestController
class A {
  @GetMapping("/x") fun `do it`(): String = ""
}
