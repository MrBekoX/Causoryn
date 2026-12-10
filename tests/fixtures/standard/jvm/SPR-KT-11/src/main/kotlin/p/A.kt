package p
@org.springframework.web.bind.annotation.RestController
@org.springframework.web.bind.annotation.RequestMapping("/a")
class A {
  @org.springframework.web.bind.annotation.GetMapping("/b") fun b(): String = ""
}
