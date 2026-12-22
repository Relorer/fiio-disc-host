    .text
    .set noreorder
    .abicalls
    .globl disc_entry
    .ent disc_entry
disc_entry:
    move    $s0, $v0        # rtld finalizer
    bal     1f
    nop
1:  .cpload $ra
    lw      $a1, 0($sp)     # argc
    addiu   $a2, $sp, 4     # argv
    lw      $a0, %got(main)($gp)
    lw      $a3, %got(disc_init)($gp)
    move    $t0, $sp
    addiu   $sp, $sp, -32  # o32 home area and three stack arguments
    sw      $zero, 16($sp)
    sw      $s0, 20($sp)
    sw      $t0, 24($sp)
    move    $ra, $zero
    lw      $t9, %call16(__libc_start_main)($gp)
    jalr    $t9
    nop
    break
    .end disc_entry

    .section .rodata
    .align 2
    .globl _IO_stdin_used
    .type _IO_stdin_used,@object
    .size _IO_stdin_used,4
_IO_stdin_used:
    .word 0x20001

    .section .note.GNU-stack,"",@progbits
