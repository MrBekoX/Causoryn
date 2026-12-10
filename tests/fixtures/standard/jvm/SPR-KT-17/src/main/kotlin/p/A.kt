package p
import org.springframework.web.bind.annotation.*

@RestController
class A {
  @GetMapping("/u/{id:\\d+}") fun x(): String = ""
  @GetMapping("/v/{id:[0-9]+}") fun y(): String = ""
}
