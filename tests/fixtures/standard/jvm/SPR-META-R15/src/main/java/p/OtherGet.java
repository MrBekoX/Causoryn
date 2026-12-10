package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@JsonGet
public @interface OtherGet {
  @AliasFor(annotation = JsonGet.class)
  String[] value() default {};
}
