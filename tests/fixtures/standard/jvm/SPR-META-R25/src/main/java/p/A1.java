package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a1")
public class A1 {
  @L1(a = "/x")
  public String h() { return ""; }
}
