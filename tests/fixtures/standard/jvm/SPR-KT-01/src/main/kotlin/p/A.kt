package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/a")
class A {
  @GetMapping("/b") fun b(): String = ""
  @PostMapping fun c(): String = ""
}
