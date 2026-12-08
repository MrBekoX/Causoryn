package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @Hdr("/h") public String h() { return ""; }
  @Hdr public String h2() { return ""; }
  @Exp(path = "/e") public String e() { return ""; }
}
