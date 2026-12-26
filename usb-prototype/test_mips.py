"""Run after build.py and node usb-prototype/test.mjs. Needs unicorn, pyelftools."""
from pathlib import Path
import struct
from elftools.elf.elffile import ELFFile
from unicorn import Uc, UC_ARCH_MIPS, UC_MODE_MIPS32, UC_HOOK_CODE
from unicorn.mips_const import (UC_MIPS_REG_SP, UC_MIPS_REG_RA, UC_MIPS_REG_PC,
    UC_MIPS_REG_A0, UC_MIPS_REG_A1, UC_MIPS_REG_A2, UC_MIPS_REG_V0, UC_MIPS_REG_T9)

root=Path('build/usb-proto')
elf=ELFFile(open(root/'disc-usb','rb'))
dyn={t.entry.d_tag:t.entry.d_val for t in elf.get_section_by_name('.dynamic').iter_tags()}
symbols=list(elf.get_section_by_name('.dynsym').iter_symbols())
def test(case):
    u=Uc(UC_ARCH_MIPS,UC_MODE_MIPS32)
    u.mem_map(0x10000,0x100000)
    for seg in elf.iter_segments():
        if seg.header.p_type=='PT_LOAD': u.mem_write(seg.header.p_vaddr,seg.data())
    got=dyn['DT_PLTGOT']+4*dyn['DT_MIPS_LOCAL_GOTNO']
    imports={}
    for i,sym in enumerate(symbols[dyn['DT_MIPS_GOTSYM']:]):
        addr=0x50000+i*16
        imports[addr]=sym.name
        u.mem_write(got+i*4,struct.pack('<I',addr))
    u.reg_write(UC_MIPS_REG_SP,0xf0000)
    frames=bytearray((root/'frames').read_bytes())
    if case=='bad': frames[40000]^=1
    if case=='cancel': frames=frames[:3*16384]+frames[:16384]
    if case=='path': frames[16400]=47
    events=[bytes(8)+bytes([2,0,0,0])]
    out=bytearray()
    acks=[]
    descriptors=[]
    calls=[]
    def text(addr):return bytes(u.mem_read(addr,250)).split(b'\0')[0]
    def call(u,addr,size,_):
        a,b,c=[u.reg_read(i) for i in [UC_MIPS_REG_A0,UC_MIPS_REG_A1,UC_MIPS_REG_A2]]
        name=imports[addr]
        calls.append(name)
        ret=0
        if name=='__libc_start_main':
            u.reg_write(UC_MIPS_REG_T9,a)
            u.reg_write(UC_MIPS_REG_A0,1)
            u.reg_write(UC_MIPS_REG_RA,0x60000)
            u.reg_write(UC_MIPS_REG_PC,a)
            return
        if name=='open':ret={b'ffs/ep0':3,b'ffs/ep1':4,b'ffs/ep2':5,b'ready':6}.get(text(a),7)
        elif name=='write':
            d=bytes(u.mem_read(b,c))
            if a==3:descriptors.append(d)
            elif a==5:acks.append(struct.unpack('<4I',d))
            elif a==7:out.extend(d)
            ret=c
        elif name=='read':
            if a==3:d=events.pop() if events else b''
            else:
                d=bytes(frames[:min(c,4096)])
                del frames[:len(d)]
            if d:u.mem_write(b,d)
            ret=len(d)
        elif name=='memset':u.mem_write(a,bytes([b])*c);ret=a
        elif name=='memcpy':u.mem_write(a,bytes(u.mem_read(b,c)));ret=a
        elif name=='memchr':
            i=bytes(u.mem_read(a,c)).find(bytes([b&255]))
            ret=a+i if i>=0 else 0
        elif name=='statvfs':u.mem_write(b,struct.pack('<5I',4096,4096,999999,999999,999999))
        elif name=='mkdtemp':ret=a
        elif name=='access':ret=-1
        elif name not in ('setvbuf','signal','sigaction','printf','puts','close','mkdir',
                          'snprintf','fsync','rename','unlink'):raise AssertionError(name)
        u.reg_write(UC_MIPS_REG_V0,ret&0xffffffff)
        u.reg_write(UC_MIPS_REG_PC,u.reg_read(UC_MIPS_REG_RA))
    u.hook_add(UC_HOOK_CODE,call,begin=0x50000,end=0x50fff)
    u.emu_start(elf.header.e_entry,0x60000,count=4000000)
    assert u.reg_read(UC_MIPS_REG_PC)==0x60000
    assert len(descriptors)==2 and len(descriptors[0])==int.from_bytes(descriptors[0][4:8],'little')
    assert b'WINUSB' in descriptors[0]
    assert ('rename' in calls)==(case=='ok')
    if case=='ok':
        assert out==bytes(i%251 for i in range(35001))
        assert acks[-1]==(0x314f4946,0,35001,4)
    if case=='bad':assert acks[-1][1]==5 and 'unlink' in calls
    if case=='cancel':assert 'unlink' in calls and acks[-1][1]==0
    if case=='path':assert acks[1][1]==2 and 'mkdir' not in calls
    print(case,'passed')
for case in ['ok','bad','cancel','path']:test(case)
