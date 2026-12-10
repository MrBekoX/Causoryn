package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a2")
public class A2 {
  @L1(b = "/x")
  public String h() { return ""; }
}
