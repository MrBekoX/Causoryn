package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a0")
public class A0 {
  @Q1("/x")
  public String h() { return ""; }
}
