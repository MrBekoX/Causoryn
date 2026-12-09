package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a8")
public class A8 {
  @L1(a = "/x", b = "/x")
  public String h() { return ""; }
}
