        .code16
        .intel_syntax noprefix
        .text
        .globl _start
_start:
        cli
        xor ax, ax
        mov ss, ax
        mov sp, 0x7C00
        mov ds, ax
        mov es, ax
        sti
        cld
        mov si, 0x7C00
        mov di, 0x0600
        mov cx, 256
        rep movsw
        .byte 0xEA
        .word relocated
        .word 0
relocated:
        mov byte ptr [drive], dl
        mov si, 0x07BE
        mov cx, 4
find:
        test byte ptr [si], 0x80
        jnz found
        add si, 16
        loop find
        jmp fail
found:
        mov eax, dword ptr [si + 8]
        mov dword ptr [dap_lba], eax
        mov si, offset dap
        mov ah, 0x42
        mov dl, byte ptr [drive]
        int 0x13
        jc fail
        cmp word ptr [0x7DFE], 0xAA55
        jne fail
        mov dl, byte ptr [drive]
        .byte 0xEA
        .word 0x7C00
        .word 0
fail:
        int 0x18
        jmp fail
drive:  .byte 0
dap:    .byte 16, 0
        .word 1
        .word 0x7C00, 0
dap_lba:
        .long 0, 0
