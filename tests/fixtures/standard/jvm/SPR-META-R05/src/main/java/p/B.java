package p;
import org.springframework.web.bind.annotation.*;

@Api
public class B {
  @GetMapping("/y") public String y() { return ""; }
}
