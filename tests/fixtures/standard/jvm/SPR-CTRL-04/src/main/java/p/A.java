package p;
import org.springframework.web.bind.annotation.*;

public class A {
  @GetMapping("/b") public String b() { return ""; }
}
