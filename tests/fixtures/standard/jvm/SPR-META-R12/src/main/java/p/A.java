package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @SuperGet("/x") public String x() { return ""; }
  @SuperGet public String none() { return ""; }
  @AdminGet("/y") public String y() { return ""; }
}
