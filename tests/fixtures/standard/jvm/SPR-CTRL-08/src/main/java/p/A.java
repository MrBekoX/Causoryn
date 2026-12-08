package p;
@org.springframework.web.bind.annotation.RestController
@org.springframework.web.bind.annotation.RequestMapping("/a")
public class A {
  @org.springframework.web.bind.annotation.GetMapping("/b") public String b() { return ""; }
}
